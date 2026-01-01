import { test, expect, Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML } from './_helpers';

// CHANGELOG `created` CROSS-RUNTIME CONTRACT.
//
// Jira's bulk changelog endpoint returns `created` as an epoch-MILLISECONDS integer where the
// per-issue endpoint returns an ISO string. The Rust normaliser (normalize_history_created,
// src-tauri/src/jira/changelog.rs) converts an accepted integer to a canonical ISO-8601 UTC string
// ("2026-07-23T09:46:40.123Z") and passes an ISO string through verbatim. That canonicalisation
// is only safe if parseJiraDate can read the exact form Rust emits — nothing else pins it, so a
// change to either runtime could shift every transition timestamp silently.
//
// Both runtimes read the SAME fixture (the Rust conformance test reads it too), so they cannot
// drift apart: a case with a non-null expectIso is one Rust ACCEPTS and canonicalises to that
// string; a null expectIso is rejected in Rust and never reaches JS.
const FIXTURE = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'changelog_created_conformance.json'), 'utf8'),
) as { cases: { created: unknown; expectIso: string | null; note: string }[] };

// Epoch milliseconds or null — a Date can't survive page.evaluate serialization, and an
// Invalid Date's NaN getTime() doesn't survive it intact either, so normalise in-page.
const epochOf = (page: Page, s: string) =>
  page.evaluate((x) => {
    const d = parseJiraDate(x);
    return d && !isNaN(d.getTime()) ? d.getTime() : null;
  }, s);

test('every canonical changelog timestamp Rust emits parses, and a bare epoch does not', async ({ page }) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();

  // The epoch→canonical-ISO pairs: Rust turned `created` into `expectIso`, so JS must read
  // `expectIso` back to the very same instant. Expected values come from the fixture's raw
  // integers, not from any re-computation of the parser.
  const pairs = FIXTURE.cases.filter(c => typeof c.expectIso === 'string' && typeof c.created === 'number');
  expect(pairs.length).toBeGreaterThanOrEqual(6);   // non-vacuity: a gutted fixture must not pass
  for (const c of pairs) {
    expect(await epochOf(page, c.expectIso!), c.note).toBe(c.created);
  }

  // The verbatim pass-through case (an offset-bearing per-issue ISO string) must still parse.
  // No calendar-day assertion here: viewer-local day bucketing of an offset is settled by the
  // parser-6 offset handling and is not this contract's business.
  const verbatim = FIXTURE.cases.filter(c => typeof c.expectIso === 'string' && typeof c.created === 'string');
  expect(verbatim.length).toBeGreaterThanOrEqual(1);
  for (const c of verbatim) {
    expect(await epochOf(page, c.expectIso!), c.note).not.toBeNull();
  }

  // And the failure the normaliser exists to prevent: a BARE epoch integer, stringified, is not
  // a readable date. If this ever parsed, the raw bulkfetch value could masquerade as a timestamp
  // and the normaliser would be decorative.
  expect(await epochOf(page, String(1784800000123))).toBeNull();
});
