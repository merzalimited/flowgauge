import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// Sibling of tests/prototype-named-status-seed.spec.ts, on the OTHER name-keyed map:
// state.statusCategoriesById, projected by deriveStatusCategoriesFromStages
// (04-csv-parsing.js). Built as a plain `{}`, a status literally named '__proto__' read
// back as Object.prototype, and effectiveStatusCategory — the shared status-category
// resolver — returned that OBJECT to every consumer through its `if (ov) return ov`
// branch, where each expects one of the product's category strings.
//
// What this pins is the RESOLVER's output, not the map's contents: with the map built
// null-prototype the resolved category arrives via the mapJiraStatusCategory(row.statusCategory)
// fallback rather than from the projected map, because the upstream inference map
// (`const inferred = {}`, same file) drops a '__proto__' key on the same plain-object
// defect, so the status never reaches a stage at all — a separate, tracked defect whose
// fix would change stage count and Time-in-Status ordering.
//
// Mutation that reddens this: build that map as `{}` instead of Object.create(null) →
// the resolver returns Object.prototype, an object, for the '__proto__' status.

// Transition-format (no [CHART] Time in Status — name-keyed detection, per
// docs/FIXTURES.md §1), so the category map is keyed by status NAME and '__proto__'
// is genuinely one of those keys.
const CSV = [
  'Key,Status,Resolution,Status Transition,Status Transition.authorDisplayName,' +
    'Status Transition.authorEmail,Status Transition.date,Status Transition.from,' +
    'Status Transition.id,Status Transition.to,Status Category Changed,Status Category,Resolved,Created',
  'PK-1,__proto__,,,,,,,,,,In Progress,,1/1/2025 9:00:00',
  'PK-2,Done,Done,4001,Priya Rao,,1/2/2025 9:00:00,__proto__,4001,Done,1/2/2025 9:00:00,Done,1/2/2025 9:00:00,1/1/2025 9:00:00',
].join('\n');

// Independent oracle: the product's three category values. Object.prototype is not one.
const CATEGORIES = ['todo', 'active', 'done'];

test('a status named after a prototype key resolves to a real category', async ({ page }) => {
  await page.goto(INDEX_HTML);
  await page.evaluate(() => localStorage.clear());
  await page.locator('#fileInput').setInputFiles({
    name: 'proto_status.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(CSV),
  });
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

  const out = await page.evaluate(() => {
    const resolved = effectiveStatusCategory({ status: '__proto__', statusCategory: 'In Progress' } as NormalizedIssue);
    return { format: state.inputFormat, resolvedType: typeof resolved, resolved: String(resolved) };
  });

  expect(out.format).toBe('transitions');

  // The shared resolver hands its consumers a category STRING, never Object.prototype.
  expect(out.resolvedType).toBe('string');
  expect(CATEGORIES).toContain(out.resolved);

  // A '__proto__' status is neither To Do nor Done by name, and its Status Category
  // column says In Progress: the category is 'active'.
  expect(out.resolved).toBe('active');
});
