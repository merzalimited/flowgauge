import { test, expect } from '@playwright/test';

// Protects the suite-wide time zone pin in playwright.config.ts: without it, Node and the
// browser take the host's zone, so a date result can pass locally and fail on the UTC CI runner.
// The timezoneId fixture assertion covers the context option itself, which a host TZ
// environment variable would otherwise mask (Chromium inherits TZ when no context option is set).
test('the suite computes under the pinned Europe/London time zone in Node and the browser', async ({ page, timezoneId }) => {
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('Europe/London');
  const pageZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(pageZone).toBe('Europe/London');
  expect(timezoneId).toBe('Europe/London');
});
