import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { INDEX_HTML } from './_helpers';

// THE USAGE MODEL: the price table (src/script/01d-usage-prices.js) and the reference engine's parser and
// aggregator over the usage file (tests/_usage-reference-engine.js), added to the page once it loads and run
// over the page's globals. The pricing, aggregation, parsing and Los Angeles day cases are pinned in
// scripts/lib/usage-model.test.mjs and scripts/lib/usage-join.test.mjs; the Tokyo day stays here as the
// browser's one run of the aggregator under a zone ahead of UTC.

const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'usage-view');
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

type Tally = {
  turns: number; cost: number; unreportedCache: number; longContext: number; cacheWriteUnreported: number; codexCacheWriteUnreported: number; thinkingReported: number; sessions: Set<string>;
  outputUnrecorded: number; outputRecovered: number; outputUnchecked: number;
  costByClass: Record<'input' | 'cacheRead' | 'cacheWrite' | 'output', number>;
  tokens: Record<'input' | 'cacheRead' | 'cacheWrite5m' | 'cacheWrite1h' | 'cacheWrite' | 'output' | 'thinking', number>;
  unpriced: { count: number; reasons: Record<string, number> };
};

async function open(page: Page) {
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.addScriptTag({ path: path.resolve(__dirname, '_usage-reference-engine.js') });
}

// Aggregates `text` in the page with the reference engine (tests/_usage-reference-engine.js) over a preset's days and
// returns each day as plain data. Dates become local YYYY-MM-DD strings, since a Date would serialise as a UTC instant.
function aggregateIn(page: Page, text: string, range: { preset: UsageRange['preset'] }, today: [number, number, number]) {
  return page.evaluate(({ text, range, today }) => {
    const ymd = (d: Date | null) => d && `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const flat = (t: Tally) => ({ ...t, sessions: t.sessions.size });
    const { parseUsageJsonl, aggregateUsage, USAGE_FILTER_ALL, USAGE_PRICES } = usageReferenceEngine();
    const parsed = parseUsageJsonl(text);
    if (parsed.corrupt) throw new Error(`fixture parsed as corrupt: ${JSON.stringify(parsed.reason)}`);
    const a = aggregateUsage(parsed.rows, { preset: range.preset, from: null }, USAGE_FILTER_ALL, USAGE_FILTER_ALL, USAGE_PRICES,
      new Date(today[0], today[1] - 1, today[2]));
    return { days: a.days!.map(({ day, tally }) => ({ day: ymd(day), ...flat(tally) })) };
  }, { text, range, today });
}

// fixtures/usage-view/midnight.jsonl: two Turns at 2026-09-01T14:30Z and 15:30Z.
// Asia/Tokyo is UTC+9: 23:30 on 1 Sept and 00:30 on 2 Sept.
test.describe('usage days in Asia/Tokyo', () => {
  test.use({ timezoneId: 'Asia/Tokyo' });
  test('a Turn after local midnight lands on the next day', async ({ page }) => {
    await open(page);
    const a = await aggregateIn(page, fixture('midnight.jsonl'), { preset: 'all' }, [2026, 9, 23]);
    expect(a.days.map((d) => [d.day, d.turns])).toEqual([['2026-09-01', 1], ['2026-09-02', 1]]);
  });
});
