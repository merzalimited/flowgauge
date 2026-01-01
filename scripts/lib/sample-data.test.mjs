import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('Empty-state storefront: Load sample data', () => {
  test('every date in the fixture matches the one format the shifter rewrites', () => {
    // The shifter regex-rewrites ONE pinned timestamp format. If a generator
    // change ever emitted a second shape (an offset, no millis, …), those
    // cells would be silently LEFT BEHIND on shift — a partially-shifted CSV
    // with resolved-before-created rows. Guard: every date-like cell in the
    // fixture bytes must match the strict pattern the shifter targets.
    const csv = readFileSync(resolve('fixtures/jira_demo_showcase.csv'), 'utf8');
    const strict = csv.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/g) ?? [];
    const loose = csv.match(/\d{4}-\d{2}-\d{2}T/g) ?? [];
    assert.ok(strict.length > 1000);
    assert.equal(loose.length, strict.length);
    // Durable guard: the fixture is synthetic (no real timezone provenance),
    // so an offset was always a generator artifact, never a fact. If a future
    // regeneration silently reintroduced one, every non-UTC viewer's day
    // buckets would disagree with the emitted calendar date — re-arming the
    // timezone-inversion advisory on the demo's first load.
    // The offset alternation covers BOTH wire forms (+0300 and +03:00). The colon form is
    // the one the shifter's STAMP regex would silently half-rewrite — it matches the naive
    // prefix and leaves the "+03:00" tail attached — so the guard has to see it too.
    const offsetBearing = csv.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(Z|[+-]\d{2}:?\d{2})/g) ?? [];
    assert.equal(offsetBearing.length, 0);
  });
});
