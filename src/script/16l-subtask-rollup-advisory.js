// ============================================================================
// SUB-TASK / PARENT ROLLUP ADVISORY
// ============================================================================
// Sub-tasks break a Story/Task/Bug into implementation pieces — Atlassian models
// them as "how the work gets done," NOT separate deliverables. Counting each
// sub-task as its own delivered item double-counts one unit of customer-visible
// work and inflates throughput, so the dashboard EXCLUDES sub-tasks from
// delivery metrics by default (state.childSplitExclusion, 05-filtering.js). That
// exclusion is NAME-keyed (sub-task/subtask), which leaves two SILENT gaps this
// advisory surfaces (the input-honesty discipline: a misleading input gets a
// detector + advisory + test, never a silent narrowing):
//
//   • The user turned the default exclusion OFF, so sub-tasks ARE counted again
//     (throughput reads high vs story-level work) — they may not realise it.
//   • A renamed or non-English sub-task type ("QA Step", "Sous-tâche") the name
//     match doesn't recognise, so it's counted as a delivery REGARDLESS of the
//     toggle — the silent-wrong case the advisory warns about.
//
// The renamed/localized case is detected STRUCTURALLY via the Parent columns,
// NOT by Parent-presence (decisively wrong: since Jira's 2023-24 unified-Parent
// rollout EVERY non-top issue has a Parent — in our own fixtures ~95% of rows,
// incl. Stories/Epics/Bugs — so "has a Parent" ≠ "is a sub-task"). The robust
// signal is parent-OF-TYPE: a row whose parent is a Story/Task/Bug sits at the
// sub-task level by Jira's fixed hierarchy (only sub-tasks are children of
// level-2 items). We flag a row when its parent's type ∈ {story,task,bug} AND its
// OWN type is unrecognised — an unnamed leaf under a standard item. This is
// HIGH-PRECISION by design: a fully-localized parent ("Geschichte") isn't matched
// so the row is silently skipped rather than false-flagged — a missed sub-task is
// a quieter failure than crying wolf on a real Story.
//
// Keep this detector gated to snapshot-format input. Transition and live imports
// also retain parent keys, but their raw rows repeat issues for status changes.
// This advisory only describes what the existing exclusion did or missed.
const SUBTASK_ROLLUP = {
  // The three canonical Atlassian level-2 work types. A row whose parent is one of
  // these is a sub-task by hierarchy. Kept a tight positive list (not "anything but
  // Epic") so a localized/renamed EPIC can't turn its child Stories into false
  // positives — precision over recall for an honesty signal.
  STANDARD_PARENT_TYPES: ['story', 'task', 'bug'],
  // Issue types we already understand, so D2 only flags genuinely UNrecognised leaf
  // types (a renamed/localized sub-task), never a mis-parented standard item.
  RECOGNISED_TYPES: ['story', 'task', 'bug', 'epic', 'initiative', 'sub-task', 'subtask'],
  // The names the "Exclude sub-tasks" toggle removes (when on) or counts (when off) on a
  // Jira board, read from the same table the exclusion reads.
  NAMED_SUBTASK_TYPES: WORK_ITEM_TYPES.jira
    .filter(row => row.level === 'child-split')
    .map(row => row.name.toLowerCase()),
};

// Pure: classify rawRows by Jira hierarchy and decide whether there is an honesty
// gap worth surfacing. `opts` = { excludeOn, isSnapshot } (the toggle state + the
// import format — both pure inputs so the memo below can key on them). Returns
// { total, namedSubtasks, d2Renamed, d2Types[], excludeOn } when a gap exists,
// else null. A gap = sub-tasks being COUNTED: either the exclusion is OFF with
// named sub-tasks present, or D2 found unrecognised sub-tasks (counted regardless
// of the toggle, because the name match can't see them).
/** @param {readonly RawIssueRow[]|null|undefined} rawRows @param {{excludeOn?: boolean, isSnapshot?: boolean}} [opts] */
function detectSubtaskRollup(rawRows, opts) {
  const rows = rawRows || [];
  const { excludeOn = true, isSnapshot = false } = opts || {};
  // The detector expects one raw row per issue, as supplied by the snapshot path.
  if (!isSnapshot || rows.length === 0) return null;

  const typeOf = (/** @type {RawIssueRow|null|undefined} */ r) => ((r && (r['Issue Type'] || r['Type'])) || '').trim();
  const { NAMED_SUBTASK_TYPES, RECOGNISED_TYPES, STANDARD_PARENT_TYPES } = SUBTASK_ROLLUP;

  // Pass 1: index every issue by its id and key so a child can resolve its parent's
  // TYPE (the parent may appear anywhere in the file). `Parent` holds the parent's
  // numeric Issue id (verified == parent.Issue id); `Parent key` holds its key.
  const typeById = Object.create(null);
  const typeByKey = Object.create(null);
  let total = 0;
  for (const r of rows) {
    const t = typeOf(r);
    if (!t) continue;               // continuation / multiline-cell rows carry no type
    total++;
    const id = ((r['Issue id'] || '') + '').trim();
    const key = ((r['Issue key'] || r['Key'] || '') + '').trim();
    if (id) typeById[id] = t;
    if (key) typeByKey[key] = t;
  }
  if (total === 0) return null;

  // Pass 2: count named sub-tasks (D1) and structurally-detected renamed ones (D2).
  let namedSubtasks = 0;
  let d2Renamed = 0;
  const d2TypeSet = Object.create(null);
  for (const r of rows) {
    const t = typeOf(r);
    if (!t) continue;
    const tl = t.toLowerCase();
    if (NAMED_SUBTASK_TYPES.indexOf(tl) !== -1) { namedSubtasks++; continue; }
    // D2 — an UNrecognised leaf type whose parent is a standard work item.
    if (RECOGNISED_TYPES.indexOf(tl) !== -1) continue;
    const pid = ((r['Parent'] || '') + '').trim();
    const pkey = ((r['Parent key'] || '') + '').trim();
    const parentType = (pid && typeById[pid]) || (pkey && typeByKey[pkey]) || '';
    if (parentType && STANDARD_PARENT_TYPES.indexOf(parentType.toLowerCase()) !== -1) {
      d2Renamed++;
      d2TypeSet[t] = true;
    }
  }

  // Fire only on a real honesty gap (see header). The default ON state with only
  // recognised sub-tasks is CORRECT and already disclosed by the toggle — staying
  // silent there keeps the tray for problems, not for normal behaviour.
  const gap = (!excludeOn && namedSubtasks > 0) || d2Renamed > 0;
  if (!gap) return null;
  return { total, namedSubtasks, d2Renamed, d2Types: Object.keys(d2TypeSet), excludeOn };
}

// Registered in 16z-advisory-registry.js as a defineAdvisory({...}) entry (slotId
// 'pageSubtaskRollupBanner'); the registry owns the memo (keyed on state.rows +
// state.childSplitExclusion — the gap depends on the toggle), the slot lookup, the
// collapse gate, and the render. This file keeps only the pure
// detectSubtaskRollup(rawRows, opts) above.
