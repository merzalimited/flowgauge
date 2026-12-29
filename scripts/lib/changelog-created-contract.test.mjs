import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPage, pageSource } from './page-source.mjs';

process.env.TZ = 'Europe/London';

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
const FIXTURE = JSON.parse(readFileSync(resolve('fixtures', 'changelog_created_conformance.json'), 'utf8'));

const sources = pageSource(['02f-date-calculations', '04a-csv-workflow']);
// parseJiraDate reads the page's slash order, which starts as 'mdy'.
const { parseJiraDate } = loadPage(sources, ['parseJiraDate'], { state: { slashDateOrder: 'mdy' } }).page;

// Epoch milliseconds, or null for no date or an Invalid Date.
const epochOf = s => {
  const d = parseJiraDate(s);
  return d && !isNaN(d.getTime()) ? d.getTime() : null;
};

test('every canonical changelog timestamp Rust emits parses, and a bare epoch does not', () => {
  // The epoch→canonical-ISO pairs: Rust turned `created` into `expectIso`, so JS must read
  // `expectIso` back to the very same instant. Expected values come from the fixture's raw
  // integers, not from any re-computation of the parser.
  const pairs = FIXTURE.cases.filter(c => typeof c.expectIso === 'string' && typeof c.created === 'number');
  assert.ok(pairs.length >= 6);   // non-vacuity: a gutted fixture must not pass
  for (const c of pairs) {
    assert.strictEqual(epochOf(c.expectIso), c.created, c.note);
  }

  // The verbatim pass-through case (an offset-bearing per-issue ISO string) must still parse.
  // No calendar-day assertion here: viewer-local day bucketing of an offset is settled by the
  // parser-6 offset handling and is not this contract's business.
  const verbatim = FIXTURE.cases.filter(c => typeof c.expectIso === 'string' && typeof c.created === 'string');
  assert.ok(verbatim.length >= 1);
  for (const c of verbatim) {
    assert.notStrictEqual(epochOf(c.expectIso), null, c.note);
  }

  // And the failure the normaliser exists to prevent: a BARE epoch integer, stringified, is not
  // a readable date. If this ever parsed, the raw bulkfetch value could masquerade as a timestamp
  // and the normaliser would be decorative.
  assert.strictEqual(epochOf(String(1784800000123)), null);
});
