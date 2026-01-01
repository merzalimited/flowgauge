import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { INDEX_HTML } from './_helpers';

// Live-pull PURE adapters (00a-live-issue-mapping.js). They are script-scope
// globals (top-level declarations), reachable directly in page.evaluate exactly
// like computeFlowFromTransitions — no CSV upload, no Tauri, no network. The Flag
// shape used here is the one Jira returns
// (recorded in fixtures/jira_flag_changelog_shape.json, which no test reads): fieldId 'customfield_10021', label
// 'Flagged' (NOT 'Flag'), toString 'Impediment' (on) / '' (off).
test.describe('Live-connect pure adapters', () => {
  // Create-flagged and NEVER changed: a flag set on the create screen and never cleared emits
  // ZERO Flagged changelog entries, so reconstruction sees nothing — but the CURRENT flag is on. The
  // 6th arg (currentFlag, from issue.fields.flagged) recovers the creation->cap block. Without it the
  // item reads 0 blocked while showing as currently flagged.
  test('created-flagged with NO changelog events at all: currentFlag recovers the creation->now block', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const { withFlag, withoutFlag } = await page.evaluate(() => {
      const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
      const created = D(1, 2);            // created flagged on Jan2, never changed
      const noEvents: any[] = [];          // empty changelog — no flag history at all
      return {
        withFlag: jiraFlagsToBlockedIntervals(noEvents, null, Date.UTC(2025, 0, 12), created, undefined, true),
        withoutFlag: jiraFlagsToBlockedIntervals(noEvents, null, Date.UTC(2025, 0, 12), created, undefined, false),
      };
    });
    // Current flag ON + no events => synthesize creation(Jan2) -> now(Jan12) = 10 days, still open.
    expect(withFlag.timesBlocked).toBe(1);
    expect(withFlag.totalBlockedDays).toBeCloseTo(10, 5);
    expect(withFlag.currentlyFlagged).toBe(true);
    // Current flag OFF + no events => genuinely never blocked; no synthesis (mutation that drops the
    // currentFlag guard would wrongly fabricate a block here => red).
    expect(withoutFlag.timesBlocked).toBe(0);
    expect(withoutFlag.totalBlockedDays).toBeCloseTo(0, 5);
  });

  // Single-source binding: the SAME fixture is asserted from Rust (src-tauri/src/jira/changelog/tests.rs
  // flag_predicate_conforms_to_shared_fixture) against is_flag_item. Both runtimes must agree on
  // every case, or the predicate has drifted again (a re-provisioned-flag-id tenant silently
  // lost all blocker history because the two languages disagreed).
  test('flag predicate conforms to the shared fixture (Rust/JS single-source)', async ({ page }) => {
    const fixture = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'flag_predicate_conformance.json'), 'utf8')
    );
    await page.goto(INDEX_HTML);
    for (const c of fixture.cases) {
      const isFlag = await page.evaluate(
        ({ item, resolved }) => {
          return jiraIsFlagItem(item, resolved);
        },
        { item: c.item, resolved: fixture.resolvedFlagField }
      );
      expect(isFlag, c.note).toBe(c.isFlag);
    }
  });

  // --- jiraLinksToDependencies ----------------------------------------

  // Single-source binding with Rust flatten_issue_links: the SAME fixture drives both halves
  // (raw -> flattened in Rust, flattened -> dependencies here). Only an INWARD link whose
  // type's inward text is in the house allowlist is a dependency; a type NAME never decides,
  // because a tenant type named "Dependency" whose inward text reads in the blocker direction
  // would swap blocker and blocked (fixture case 3).
  test('issue links conform to the shared fixture: only inward blocking-type links become dependencies', async ({ page }) => {
    const fixture = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'issue_links_conformance.json'), 'utf8')
    );
    await page.goto(INDEX_HTML);
    const out = await page.evaluate((flattened) => {
      return jiraLinksToDependencies(flattened);
    }, fixture.flattened);
    expect(out).toEqual(fixture.dependencies);
  });

  // The cause-tag store keys on blockedEpisodeId(key, start). Both start sources are
  // Jira-owned and stable: a flag-on changelog timestamp, or the created date for the
  // create-already-flagged synthesis. Two reconstructions of the same history must agree.
  test('an episode id is identical across two reconstructions of the same history, including the create-already-flagged case', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const out = await page.evaluate(() => {
      const D = (m: number, d: number) => new Date(Date.UTC(2025, m - 1, d)).toISOString();
      const createFlagged = [{ created: D(1, 5), items: [{ field: 'Flagged', fieldId: 'customfield_10021', fromString: 'Impediment', toString: '' }] }];
      const later = [{ created: D(1, 8), items: [{ field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }] }];
      const id = (h: any, created: string) => {
        const b = jiraFlagsToBlockedIntervals(h, null, Date.UTC(2025, 0, 12), created);
        return b.intervals.map((iv: any) => blockedEpisodeId('TEAM-1', iv.start));
      };
      return {
        synthA: id(createFlagged, D(1, 1)), synthB: id(createFlagged, D(1, 1)),
        laterA: id(later, D(1, 1)), laterB: id(later, D(1, 1)),
        createdMs: Date.UTC(2025, 0, 1), onMs: Date.UTC(2025, 0, 8),
      };
    });
    expect(out.synthA).toEqual(out.synthB);
    expect(out.synthA).toEqual([`TEAM-1@${out.createdMs}`]);
    expect(out.laterA).toEqual(out.laterB);
    expect(out.laterA).toEqual([`TEAM-1@${out.onMs}`]);
  });

  // --- jiraChangelogToTransitions -------------------------------------------

  test('changelog->transitions keeps only status items, sorted, with author', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const t = await page.evaluate(() => {
      const histories = [
        { created: '2025-01-20T00:00:00Z', author: { displayName: 'Bob' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
        { created: '2025-01-10T00:00:00Z', author: { displayName: 'Ann' }, items: [
          { field: 'status', fromString: 'To Do', toString: 'In Progress' },
          { field: 'Flagged', fieldId: 'customfield_10021', toString: 'Impediment' }, // must be filtered out
          { field: 'assignee', toString: 'Ann' },                                     // must be filtered out
        ] },
      ];
      return jiraChangelogToTransitions(histories);
    });
    expect(t).toHaveLength(2);                          // 2 status items, the Flag + assignee dropped
    expect(t[0]).toMatchObject({ from: 'To Do', to: 'In Progress', author: 'Ann' }); // sorted: Jan10 first
    expect(t[1]).toMatchObject({ from: 'In Progress', to: 'Done', author: 'Bob' });
  });

  // --- jiraIssueToCsvRow + the column-name bridge ---------------------------

  test('issue->csv rows carry the transition columns AND make detectInputFormat route to transitions', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const out = await page.evaluate(() => {
      const issue = {
        key: 'TEAM-1',
        fields: { summary: 'S', issuetype: 'Story', status: 'Done', statusCategory: 'Done', priority: 'High', assignee: 'Ann', reporter: 'Bob', project: 'TEAM', labels: ['backend', 'api'], resolutiondate: '2025-01-20T00:00:00Z', created: '2025-01-01T00:00:00Z', flagged: true },
        changelog: { histories: [
          { created: '2025-01-10T00:00:00Z', author: { displayName: 'Ann' }, items: [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }] },
          { created: '2025-01-20T00:00:00Z', author: { displayName: 'Bob' }, items: [{ field: 'status', fromString: 'In Progress', toString: 'Done' }] },
        ] },
      };
      const rows = jiraIssueToCsvRow(issue);
      // Route detection keys on state.columns — prove the emitted column names are load-bearing.
      state.columns = JIRA_LIVE_COLUMNS;
      const detected = detectInputFormat();
      // Mutate a required column name off-contract -> must fall back to snapshot.
      state.columns = JIRA_LIVE_COLUMNS.map((c: string) => (c === 'Status Transition.from' ? 'transitionFrom' : c));
      const detectedAfterRename = detectInputFormat();
      return { rows, detected, detectedAfterRename };
    });
    expect(out.rows).toHaveLength(2);                                  // one row per status transition
    expect(out.rows[0]['Issue key']).toBe('TEAM-1');
    expect(out.rows[0]['Custom field (Flagged)']).toBe('Impediment');  // current flag carried -> norm.flagged
    // Field parity with the CSV path (filters + Label breakdown + item detail).
    expect(out.rows[0]['Priority']).toBe('High');
    expect(out.rows[0]['Assignee']).toBe('Ann');
    expect(out.rows[0]['Reporter']).toBe('Bob');
    expect(out.rows[0]['Project key']).toBe('TEAM');
    expect(out.rows[0]['Labels']).toBe('backend');                     // each label its own column...
    expect(out.rows[0]['Labels_1']).toBe('api');                       // ...so collectMultiValue('Labels') -> ['backend','api']
    expect(out.rows[0]['Status Transition.from']).toBe('To Do');
    expect(out.rows[1]['Status Transition.to']).toBe('Done');
    expect(out.detected).toBe('transitions');                         // the column bridge works
    expect(out.detectedAfterRename).toBe('snapshot');                 // ...and is load-bearing
  });

  // --- jiraResolveFlagFieldId (portability: match by NAME, not a hardcoded id) ---

  test('resolves the Flagged field id by type/untranslatedName/name, not a hardcoded id', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const out = await page.evaluate(() => {
      const FLAG_TYPE = 'com.atlassian.jira.plugin.system.customfieldtypes:flagged';
      return {
        // Tenant where Flagged is NOT customfield_10021: resolved by field TYPE (most portable).
        byType: jiraResolveFlagFieldId([
          { id: 'customfield_10001', name: 'Sprint', schema: { custom: 'x' } },
          { id: 'customfield_10300', name: 'Flagged', schema: { custom: FLAG_TYPE } },
        ]),
        // Renamed display name but English untranslatedName still 'Flagged'.
        byUntranslated: jiraResolveFlagFieldId([
          { id: 'customfield_10044', name: 'Bloqueado', untranslatedName: 'Flagged' },
        ]),
        // Last resort: plain display name.
        byName: jiraResolveFlagFieldId([{ id: 'customfield_10021', name: 'Flagged' }]),
        // No Flagged field present, or junk input → null (caller falls back to the default).
        none: jiraResolveFlagFieldId([{ id: 'customfield_10001', name: 'Sprint' }]),
        empty: jiraResolveFlagFieldId([]),
        notArray: jiraResolveFlagFieldId(null),
      };
    });
    expect(out.byType).toBe('customfield_10300');
    expect(out.byUntranslated).toBe('customfield_10044');
    expect(out.byName).toBe('customfield_10021');
    expect(out.none).toBeNull();
    expect(out.empty).toBeNull();
    expect(out.notArray).toBeNull();
  });
});

// Board-config adapters: the live path seeds the TRUE board (ordered columns incl.
// empty, Jira categories) instead of inferring. These are PURE — no Tauri/network.
test.describe('Live-connect board-config adapters', () => {
  // --- jiraBoardConfigToShape -----------------------------------------------
  test('reshapes raw config → ordered columns (status NAMES) + a name→category map', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const shape = await page.evaluate(() => {
      const raw = {
        configuration: { columnConfig: { columns: [
          { name: 'To Do', statuses: [{ id: '1' }] },
          { name: 'In Progress', statuses: [{ id: '2' }] },
          { name: 'Done', statuses: [{ id: '3' }, { id: '999' }] },   // 999 is unresolvable → dropped
          { name: 'Design', statuses: [{ id: '4' }] },                 // a real (currently empty) board column
        ] } },
        statuses: [
          { id: '10', name: 'Story', statuses: [
            { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
            { id: '2', name: 'In Progress', statusCategory: { key: 'indeterminate' } },
            { id: '3', name: 'Done', statusCategory: { key: 'done' } },
          ] },
          // a second issue type repeats id 1 (must dedupe), resolves the empty column's
          // status id 4, and carries id 5 'Triage' which is on NO board column.
          { id: '11', name: 'Bug', statuses: [
            { id: '1', name: 'To Do', statusCategory: { key: 'new' } },
            { id: '4', name: 'Ready for Design', statusCategory: { key: 'new' } },
            { id: '5', name: 'Triage', statusCategory: { key: 'new' } },
          ] },
        ],
      };
      return jiraBoardConfigToShape(raw);
    });
    expect(shape.columns.map((c: any) => c.name)).toEqual(['To Do', 'In Progress', 'Done', 'Design']);
    expect(shape.columns[2].statusNames).toEqual(['Done']);          // 999 dropped (no resolvable name)
    expect(shape.columns[3].statusNames).toEqual(['Ready for Design']);   // empty column resolves its status
    expect(shape.statusMeta).toMatchObject({ 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done', 'Ready for Design': 'todo' });
    // 'Triage' is a project status on NO board column → MUST be excluded from statusMeta,
    // or it would seed a phantom empty "board column" for a status this board lacks.
    expect(shape.statusMeta).not.toHaveProperty('Triage');
  });

  // --- deriveBoardWorkflowDefinition ----------------------------------------
  test('a changelog-only status is interleaved at its visit-rank position, not appended after Done', async ({ page }) => {
    await page.goto(INDEX_HTML);
    const out = await page.evaluate(() => {
      const columns = [
        { name: 'To Do', statusNames: ['To Do'] },
        { name: 'In Progress', statusNames: ['In Progress'] },
        { name: 'Done', statusNames: ['Done'] },
      ];
      const nameCategory = { 'To Do': 'todo', 'In Progress': 'active', 'Done': 'done' };
      // 'Selected for Development' is a renamed/removed column: in issue history, not on the
      // current board. detected = board statuses PLUS the off-board status.
      const detected = ['To Do', 'In Progress', 'Done', 'Selected for Development'];
      // Changelog visit rank (lower = earlier): it historically sat BETWEEN To Do and In Progress.
      const rank = { 'To Do': 0, 'Selected for Development': 1, 'In Progress': 2, 'Done': 3 };
      const def = deriveBoardWorkflowDefinition(columns, nameCategory, detected, rank);
      return {
        order: def.stages.map((s: any) => s.statuses[0]),
        partitions: validateWorkflowDefinition(def, detected),
        selIdx: def.stages.findIndex((s: any) => s.statuses.includes('Selected for Development')),
        doneIdx: def.stages.findIndex((s: any) => s.statuses.includes('Done')),
      };
    });
    expect(out.partitions).toBe(true);   // still an exact partition (no blanks, no inference fallback)
    // Interleaved at its true spot (after To Do, before In Progress), NOT appended after Done.
    expect(out.order).toEqual(['To Do', 'Selected for Development', 'In Progress', 'Done']);
    // The CFD-load-bearing invariant: the off-board status sits BEFORE Done in stage order
    // (the buggy append-after-Done would put it last → selIdx > doneIdx → flat band below Done).
    expect(out.selIdx).toBeLessThan(out.doneIdx);
  });
});
