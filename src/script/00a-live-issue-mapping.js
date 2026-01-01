// ----------------------------------------------------------------------------
// Live-pull adapters (PURE — Chromium-testable, no Tauri, no network)
// ----------------------------------------------------------------------------
// Reuses the ingest chokepoint: a live Jira pull reconstructs
// the exact long-format transition-CSV shape normalizeRows() already consumes,
// so flow / metrics / CFD / aging all work unchanged (precedence: row.flow >
// [CHART] > degrade). The native Rust command (jira_fetch) is a THIN transport:
// it returns each issue's current `flagged` bool plus its RAW changelog
// histories; ALL filtering and reshaping happens in these pure functions, which
// run in CI via a stubbed window.__TAURI__.invoke (the desktop-seam.spec.ts
// pattern). They are top-level declarations on purpose — reachable as bare
// globals in page.evaluate, exactly like computeFlowFromTransitions.
//
// The Flag (impediment) contract is FROZEN against a real-tenant capture
// (fixtures/jira_flag_changelog_shape.json, captured live): the field surfaces
// as fieldId 'customfield_10021' (label 'Flagged' on that tenant — NOT 'Flag',
// so keying on the label alone would miss it); toString non-empty ('Impediment')
// = flag ON, empty = OFF.

/**
 * @typedef {{fieldId?: string|null, field?: string|null, from?: string|null, fromString?: string|null, to?: string|null, toString?: string|null}} JiraChangelogItem
 * @typedef {{created?: string|null, author?: {displayName?: string|null}|null, items?: readonly JiraChangelogItem[]|null}} JiraChangelogHistory
 * @typedef {{summary?: string|null, issuetype?: string|null, status?: string|null, statusCategory?: string|null, resolution?: string|null,
 *   priority?: string|null, assignee?: string|null, reporter?: string|null, project?: string|null, labels?: readonly string[]|string|null,
 *   created?: string|null, resolutiondate?: string|null, updated?: string|null, statuscategorychangedate?: string|null, flagged?: boolean|null,
 *   parent?: {key?: string|null}|null, links?: unknown}} JiraLiveFields
 * @typedef {{key?: string|null, fields?: JiraLiveFields|null, changelog?: {histories?: readonly JiraChangelogHistory[]|null}|null}} JiraLiveIssue
 * @typedef {{at: string|null|undefined, from: string|null|undefined, to: string|null|undefined, author: string|null}} JiraLiveTransition
 * @typedef {Record<string, string>} JiraLiveRow
 * @typedef {{start: number, end: number, open: boolean}} BlockedInterval
 * @typedef {{totalBlockedMs: number, totalBlockedDays: number, timesBlocked: number, intervals: BlockedInterval[], currentlyFlagged: boolean}} BlockedTime
 * @typedef {{count: number, dependsOn: {key: string, summary: string}[]}} JiraDependencies
 * @typedef {BlockedTime & {available: true, links?: JiraDependencies|null}} JiraBlockedTime
 * @typedef {{id?: string|number|null, name?: string|null, statusCategory?: {key?: string|null}|null}} JiraBoardStatus
 * @typedef {{configuration?: {columnConfig?: {columns?: readonly ({name?: string|null, statuses?: readonly JiraBoardStatus[]|null}|null)[]|null}|null}|null,
 *   statuses?: readonly ({statuses?: readonly JiraBoardStatus[]|null}|null)[]|null}} JiraBoardConfig
 * @typedef {{name: string, statusNames: string[]}} LiveBoardColumn
 * @typedef {{columns: LiveBoardColumn[], statusMeta: Record<string, FlowCategory>}} LiveBoardShape
 */
const JIRA_FLAG_FIELD_ID = 'customfield_10021';
// CSV column names the live rows must carry — exactly what detectInputFormat()'s
// TRANSITION_REQUIRED_COLS keys on plus what mapNormalizedIssueFields() reads. Frozen
// as one list so state.columns and the row keys can't drift apart.
const JIRA_LIVE_COLUMNS = [
  'Issue key', 'Parent key', 'Summary', 'Issue Type', 'Status', 'Status Category', 'Resolution',
  'Priority', 'Assignee', 'Reporter', 'Project key', 'Labels',
  'Created', 'Resolved', 'Updated', 'Status Category Changed', 'Custom field (Flagged)',
  'Status Transition.from', 'Status Transition.to', 'Status Transition.date',
  'Status Transition.authorDisplayName',
];

// A changelog history item is the impediment Flag iff its fieldId matches the RESOLVED
// (tenant-specific) Flagged id — passed in from the live pull's liveConnect.flagField, the SAME id the
// current-flag bool reads — OR it has a 'flag'-prefixed label. The label is a secondary heuristic
// only: it's localizable/tenant-specific, so the resolved id is the portable signal (mirrors the
// Rust keep_item: hardcoding JIRA_FLAG_FIELD_ID would silently drop flag
// history on a re-provisioned-id + non-'flag'-label tenant). flagFieldId defaults to the common
// id when not threaded (the unit-test callers). on/off is read from toString emptiness, NOT the
// tenant-specific `to` id ('[10019]').
/** @param {JiraChangelogItem|null|undefined} item @param {string|null} [flagFieldId] @returns {boolean} */
function jiraIsFlagItem(item, flagFieldId) {
  const id = (item && item.fieldId) || '';
  const field = (item && item.field) || '';
  const fid = flagFieldId || JIRA_FLAG_FIELD_ID;
  return id === fid || /^flag/i.test(field);
}

// Raw changelog histories -> [{at, from, to, author}] for STATUS transitions only,
// sorted ascending. `at` stays
// the ISO string (parseJiraDate handles ISO); from/to are status NAMES.
/** @param {readonly JiraChangelogHistory[]|null|undefined} histories @returns {JiraLiveTransition[]} */
function jiraChangelogToTransitions(histories) {
  /** @type {JiraLiveTransition[]} */
  const out = [];
  for (const h of histories || []) {
    for (const it of (h.items || [])) {
      if (it.field === 'status') {
        out.push({ at: h.created, from: it.fromString, to: it.toString, author: (h.author && h.author.displayName) || null });
      }
    }
  }
  out.sort((a, b) => (_toMs(a.at) ?? 0) - (_toMs(b.at) ?? 0));   // _toMs = the one date-coercion seam (same as the flow engine's sorts)
  return out;
}

// Raw changelog histories -> blocked (impediment) intervals reconstructed by
// pairing flag ON/OFF events. An open block (still flagged) closes at the item's
// end (issueEnd for a completed item, else now) and is clamped there so a flag
// cleared AFTER resolution can't overstate. Tolerates unbalanced events
// (double-add ignored, remove-without-open dropped). issueEnd MUST be the same
// completion fallback the flow engine uses (resolved || statusCategoryChanged) so
// an SCC-only Done item isn't clamped at `now`. issueStart (creation) anchors the
// create-already-flagged synthesis (a flag set at creation emits no ON event, so the
// first changelog flag event is the clear). flagFieldId is the resolved Flagged id;
// currentFlag is the authoritative current-flag bool (issue.fields.flagged) used to recover
// a flagged-at-creation item that was NEVER changed (zero flag changelog events). Returns
// {available:true, ...}.
/**
 * @param {readonly JiraChangelogHistory[]|null|undefined} histories @param {FlowTimestamp} issueEnd @param {FlowTimestamp} now
 * @param {FlowTimestamp} issueStart @param {string|null} [flagFieldId] @param {boolean|null} [currentFlag] @returns {JiraBlockedTime}
 */
function jiraFlagsToBlockedIntervals(histories, issueEnd, now, issueStart, flagFieldId, currentFlag) {
  const endMs = _toMs(issueEnd);
  const nowMs = _toMs(now);
  const cap = endMs != null ? endMs : nowMs;   // resolved -> completion, else now
  const events = [];
  for (const h of histories || []) {
    for (const it of (h.items || [])) {
      if (!jiraIsFlagItem(it, flagFieldId)) continue;
      const at = _toMs(h.created);
      if (at == null) continue;
      // toString emptiness = the on/off signal (robust across tenant-specific ids);
      // fromString (id fallback) emptiness = the PRIOR state, used by the create-flagged
      // synthesis below to tell a "was-flagged -> cleared" event from a from-nothing add.
      const fromRaw = it.fromString != null ? it.fromString : it.from;
      events.push({
        at,
        flagged: !!(it.toString && String(it.toString).trim()),
        wasFlagged: !!(fromRaw != null && String(fromRaw).trim()),
      });
    }
  }
  events.sort((a, b) => a.at - b.at);

  // Create-already-flagged: Jira records NO "ON" changelog event for a flag set at
  // issue creation, so the first flag event is the CLEAR (from 'Impediment' -> ''),
  // which the pairing loop would drop as a "remove with no open block" — losing the
  // creation->first-clear blocked time. Synthesize the missing ON at creation when the
  // first event is a clear whose prior state was flagged. (Mike Bowler / JiraMetrics.)
  // `startMs < events[0].at` keeps the array ascending (the loop's precondition): if clock
  // skew between the issue `created` field and the changelog timestamps put creation at or
  // after the first clear there is no positive-duration block to recover, so skip rather
  // than prepend an out-of-order event.
  const startMs = _toMs(issueStart);
  if (startMs != null && events.length && !events[0].flagged && events[0].wasFlagged && startMs < events[0].at) {
    events.unshift({ at: startMs, flagged: true, wasFlagged: false });
  } else if (startMs != null && events.length === 0 && currentFlag) {
    // Create-flagged and NEVER changed: a flag set on the create screen that's never cleared emits
    // ZERO Flagged changelog entries, so the loop above found nothing — yet the CURRENT flag is on
    // (currentFlag, authoritative from issue.fields.flagged). Synthesize the opening ON at creation
    // so the open block (creation -> cap) is recovered; without it the item reads 0 blocked while
    // showing as currently flagged. A flag added LATER always emits an ON event, so
    // empty-history + current-flag-on ⟺ flagged at creation. Guarded on currentFlag so a genuinely
    // never-flagged, no-history item stays at zero.
    events.unshift({ at: startMs, flagged: true, wasFlagged: false });
  }

  const intervals = [];
  let openStart = null;
  for (const e of events) {
    if (e.flagged) {
      if (openStart == null) openStart = e.at;          // ignore a double-add
    } else if (openStart != null) {
      const end = cap != null ? Math.min(cap, Math.max(e.at, openStart)) : Math.max(e.at, openStart);
      // Skip a zero/negative span (a flag toggled entirely AFTER the cap, e.g. on an
      // already-resolved item) so it can't inflate timesBlocked with a 0-duration episode.
      // `open: false`: closed by a flag remove (the capped interval below says true), so a
      // consumer reads openness off the interval and never infers it from position.
      if (end > openStart) intervals.push({ start: openStart, end, open: false });
      openStart = null;
    }                                                    // a remove with no open block is dropped
  }
  // currentlyFlagged reflects an open final block regardless of cap; the interval is
  // only recorded when it has measurable duration (same zero-span guard as above).
  const currentlyFlagged = openStart != null;
  if (openStart != null && cap != null) {
    const end = Math.max(cap, openStart);
    // `open: true`: capped at the pull (or completion) rather than closed by a flag remove.
    // A flag re-added AFTER completion sets currentlyFlagged without recording an interval,
    // so "last interval of a currently-flagged row" would misname a cleared episode; the
    // mark on every interval is what lets a consumer avoid that inference.
    if (end > openStart) intervals.push({ start: openStart, end, open: true });
  }
  const totalBlockedMs = intervals.reduce((s, iv) => s + Math.max(0, iv.end - iv.start), 0);
  return {
    available: true,
    totalBlockedMs,
    totalBlockedDays: totalBlockedMs / MS_PER_DAY,
    timesBlocked: intervals.length,
    intervals,
    currentlyFlagged,
  };
}

// One live-pull issue -> the long-format transition CSV rows normalizeRows()
// consumes: one row per status transition (issue-level fields repeated), or a
// single blank-transition row for a zero-history issue (buildTransitionRows
// handles that). Dates pass through as the ISO strings parseJiraDateWithOrder accepts.
// The current flag is authoritative from issue.fields.flagged (NOT reconstructed)
// and emitted as 'Custom field (Flagged)' so mapNormalizedIssueFields() sets norm.flagged
// through its single source — keeping the "Currently blocked" count correct.
/** @param {JiraLiveIssue} issue @returns {JiraLiveRow[]} */
function jiraIssueToCsvRow(issue) {
  const f = (issue && issue.fields) || {};
  /** @type {JiraLiveRow} */
  const base = {
    'Issue key': issue.key || '',
    'Parent key': f.parent?.key ?? '',
    'Summary': f.summary || '',
    'Issue Type': f.issuetype || '',
    // Trim the current-status name so it canonicalises like the board columns
    // (jiraBoardConfigToShape trims) and the transition names (buildTransitionRows
    // trims). Without this, a whitespace-padded status would be a distinct detected
    // key from its trimmed board name → the board def fails to partition and silently
    // falls back to inference. Live-only (this adapter is the live ingest path).
    'Status': String(f.status || '').trim(),
    'Status Category': f.statusCategory || '',
    'Resolution': f.resolution || '',
    'Priority': f.priority || '',
    'Assignee': f.assignee || '',
    'Reporter': f.reporter || '',
    'Project key': f.project || '',
    'Created': f.created || '',
    'Resolved': f.resolutiondate || '',
    'Updated': f.updated || '',
    'Status Category Changed': f.statuscategorychangedate || '',
    'Custom field (Flagged)': f.flagged ? 'Impediment' : '',
  };
  // Emit each label in its OWN column (Jira CSV exports use repeated/suffixed Label
  // columns) so collectMultiValue('Labels') recovers them individually — a single
  // space-joined value would collapse to one pseudo-label and break the Label breakdown.
  const labels = Array.isArray(f.labels) ? f.labels : (f.labels ? [String(f.labels)] : []);
  labels.forEach((lab, i) => { base[i === 0 ? 'Labels' : `Labels_${i}`] = lab; });
  const transitions = jiraChangelogToTransitions((issue.changelog && issue.changelog.histories) || []);
  if (transitions.length === 0) {
    return [{ ...base, 'Status Transition.from': '', 'Status Transition.to': '', 'Status Transition.date': '', 'Status Transition.authorDisplayName': '' }];
  }
  return transitions.map(t => ({
    ...base,
    'Status Transition.from': t.from || '',
    'Status Transition.to': t.to || '',
    'Status Transition.date': t.at || '',
    'Status Transition.authorDisplayName': t.author || '',
  }));
}

// Dependencies from Jira issue links. `links` is the flattened issuelinks array the
// Rust pull emits per issue ({ typeName, inward, outward, direction, key, summary, status }),
// null/absent when the pull returned no issuelinks field (linking off, an older pull, or a
// field the account cannot see). On issue X an inward link Y reads "X <type.inward> Y", so X
// depends on Y only when the link is INWARD and its type's inward text is in the house
// allowlist below. The type NAME never decides: a tenant type named "Dependency" whose inward
// text reads in the blocker direction ("is depended on by") would otherwise swap blocker and
// blocked (fixtures/issue_links_conformance.json case 3). Jira documents link direction as
// interpretable only at the interface, so this allowlist is the house definition, in one place.
// Returns null (unavailable) for a non-array, else { count, dependsOn: [{ key, summary }] },
// deduplicated by key, so "no links" ({ count: 0 }) and "unavailable" (null) stay distinct.
const JIRA_DEPENDENCY_LINK_RULE = Object.freeze({
  inwardText: ['is blocked by', 'depends on', 'is dependent on', 'is dependent upon', 'is waiting on', 'is waiting for'],
});
/** @param {{direction?: unknown, inward?: unknown}|null|undefined} l @returns {boolean} */
function jiraLinkIsDependency(l) {
  return !!l && typeof l === 'object' && l.direction === 'inward'
    && JIRA_DEPENDENCY_LINK_RULE.inwardText.includes(String(l.inward || '').trim().toLowerCase());
}
/** @param {unknown} links @returns {JiraDependencies|null} */
function jiraLinksToDependencies(links) {
  if (!Array.isArray(links)) return null;
  const seen = new Set();
  /** @type {JiraDependencies['dependsOn']} */
  const dependsOn = [];
  links.forEach(l => {
    if (!jiraLinkIsDependency(l)) return;
    const key = typeof l.key === 'string' ? l.key.trim() : '';
    if (!key || seen.has(key)) return;
    seen.add(key);
    dependsOn.push({ key, summary: typeof l.summary === 'string' ? l.summary : '' });
  });
  return { count: links.length, dependsOn };
}

// The shared blocked-time accessor: observed GitHub label history or live Jira flag history.
// CSV rows have no flag history and return null, so duration surfaces degrade honestly.
/** @param {NormalizedIssue|null|undefined} row @returns {unknown} */
function getBlockedTime(row) {
  if (row && isGithubRow(row)) return githubBlockedTime(row);
  return (row && row.flow && row.flow.blocked) || null;
}

// True when a stored blocked record carries the three figures the headline and ranking read: finite,
// non-negative durations that agree (both writers compute days as milliseconds / MS_PER_DAY, so a real record
// matches exactly and the tolerance only absorbs floating point) and a whole, non-negative episode count.
/** @param {unknown} stored @returns {stored is Pick<BlockedTime, 'totalBlockedMs'|'totalBlockedDays'|'timesBlocked'>} */
function isBlockedTimeRecord(stored) {
  if (!stored || typeof stored !== 'object') return false;
  const { totalBlockedMs, totalBlockedDays, timesBlocked } = /** @type {Record<string, unknown>} */ (stored);
  return typeof totalBlockedMs === 'number' && Number.isFinite(totalBlockedMs) && totalBlockedMs >= 0
    && typeof totalBlockedDays === 'number' && Number.isFinite(totalBlockedDays) && totalBlockedDays >= 0
    && Math.abs(totalBlockedMs / MS_PER_DAY - totalBlockedDays) < 1e-6
    && typeof timesBlocked === 'number' && Number.isInteger(timesBlocked) && timesBlocked >= 0;
}

// True when a stored blocked record exists but cannot be read as one. A record carrying none of the three
// figures (an empty object, or intervals only) is no duration history rather than a damaged one.
/** @param {unknown} stored @returns {boolean} */
function isDamagedBlockedRecord(stored) {
  if (!stored || isBlockedTimeRecord(stored)) return false;
  if (typeof stored !== 'object') return true;
  const { totalBlockedMs, totalBlockedDays, timesBlocked } = /** @type {Record<string, unknown>} */ (stored);
  return totalBlockedMs !== undefined || totalBlockedDays !== undefined || timesBlocked !== undefined;
}

// PURE. Resolve the Flagged field's id from a /field list BY NAME (its customfield id is
// tenant-specific — customfield_10021 is only a common default; team-managed / re-provisioned
// instances differ). Prefer the locked field-TYPE (portable), then the untranslated name, then
// the display name. Returns the id or null (caller falls back to the default). SPEC-jira-data-
// capture.md: "match by NAME not custom-field id".
/** @param {unknown} fieldList @returns {string|null} */
function jiraResolveFlagFieldId(fieldList) {
  const arr = Array.isArray(fieldList) ? fieldList : [];
  const FLAG_TYPE = 'com.atlassian.jira.plugin.system.customfieldtypes:flagged';
  const hit =
    arr.find(f => f && f.schema && f.schema.custom === FLAG_TYPE) ||
    arr.find(f => f && f.untranslatedName === 'Flagged') ||
    arr.find(f => f && f.name === 'Flagged');
  return (hit && hit.id) || null;
}

// ----------------------------------------------------------------------------
// Board-config adapters (PURE — Chromium-testable, no Tauri, no network)
// ----------------------------------------------------------------------------
// The whole point of a LIVE pull vs a CSV: the API knows the TRUE board. CSV can
// only infer the workflow from whatever issue history happens to exist (empty
// columns vanish, order + categories are guessed). So on the live path we seed
// state.workflowDefinition from the board's OWN configuration — its ordered columns
// (incl. empty ones) with Jira's categories — and only fall back to inference when
// the board can't be read. These reshape the raw {configuration, statuses} the thin
// jira_board_config transport returns; the seeding wiring lives in normalizeRows.

// Jira's coarse statusCategory.key → our canon. Jira has only three buckets, so
// wait/abandoned are NEVER inferred from the board (no Jira signal) — the user
// refines those in the stage editor. 'indeterminate' and anything unexpected map to
// 'active' (a wrong 'active' is loud-not-silent — the codebase's category principle).
/** @param {unknown} key @returns {FlowCategory} */
function jiraStatusCategoryKeyToCanon(key) {
  const k = String(key || '').toLowerCase();
  if (k === 'new') return 'todo';
  if (k === 'done') return 'done';
  return 'active';
}

// Stable, filesystem-safe stage id fragment from a column/status name. Deterministic
// (no index) so a board reorder doesn't churn ids and orphan a persisted edit.
/** @param {unknown} s @returns {string} */
function liveStageIdSlug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'col';
}

// PURE. Reshape the raw {configuration, statuses} from jira_board_config into the
// board's TRUE workflow shape: ORDERED columns (incl. empty) carrying status NAMES,
// plus a name→category map (board ground truth). Board columns carry status IDs only;
// the project /statuses payload (grouped by issue type) resolves id → name + category
// for EVERY status — incl. those in empty columns, which is exactly why issue data
// alone can't do this. Names are trimmed; a column status id with no resolvable name
// is dropped (warned) so a column never carries an unmatchable key.
/** @param {JiraBoardConfig|null|undefined} raw @returns {LiveBoardShape} */
function jiraBoardConfigToShape(raw) {
  const cfg = (raw && raw.configuration) || {};
  const groups = (raw && Array.isArray(raw.statuses)) ? raw.statuses : [];
  /** @type {Record<string, {name: string, category: FlowCategory}>} */
  const idToMeta = {};
  groups.forEach(g => {
    ((g && g.statuses) || []).forEach(/** @param {JiraBoardStatus} s */ s => {
      const id = (s && s.id != null) ? String(s.id) : '';
      if (!id || idToMeta[id]) return;
      const name = String((s && s.name) || '').trim();
      if (!name) return;
      idToMeta[id] = { name, category: jiraStatusCategoryKeyToCanon(s.statusCategory && s.statusCategory.key) };
    });
  });
  const rawCols = (cfg.columnConfig && Array.isArray(cfg.columnConfig.columns)) ? cfg.columnConfig.columns : [];
  // statusMeta is restricted to statuses actually mapped to THIS board's columns — NOT
  // every project status. /project/{key}/statuses spans all issue-type workflows, so
  // folding those in would seed phantom empty "board columns" for statuses this board
  // doesn't have (e.g. another issue type's "Triage"). idToMeta (built from all groups)
  // is only the id→name resolver; statusMeta is populated from column-referenced ids.
  /** @type {LiveBoardShape['statusMeta']} */
  const statusMeta = {};
  const columns = rawCols.map(col => {
    /** @type {string[]} */
    const statusNames = [];
    ((col && col.statuses) || []).forEach(/** @param {JiraBoardStatus} s */ s => {
      const id = (s && s.id != null) ? String(s.id) : '';
      const meta = id && idToMeta[id];
      if (meta) {
        if (!statusNames.includes(meta.name)) statusNames.push(meta.name);
        statusMeta[meta.name] = meta.category;
      } else if (id) {
        console.warn(`Board column "${(col && col.name) || ''}" references status id ${id} with no resolvable name — dropped.`);
      }
    });
    return { name: String((col && col.name) || '').trim() || 'Column', statusNames };
  });
  return { columns, statusMeta };
}
// PURE. Build the ordered workflow definition for a LIVE board: one stage per board
// column in board order (incl. empty columns), each carrying its status NAMES, with
// the category taken from Jira (board ground truth). A column whose statuses span
// MULTIPLE categories is SPLIT into per-category sub-stages (same column name,
// adjacent, canon order) — collapsing a mixed column to one category would silently
// recategorise a status and manufacture the over-counting the suspicious-category
// nudge exists to catch. Any DETECTED status not on the board (a renamed/removed
// column: Jira keeps the old status in the changelog while the board drops it) is
// INTERLEAVED into board order CATEGORY-FIRST, then by changelog visit rank (inferredRank)
// within its phase, instead of appended after Done — so the result PARTITIONS the full
// detected set (validateWorkflowDefinition's contract) WITHOUT a non-done status landing
// below Done and breaking the CFD's terminal-band ordering. A status
// name in two columns is kept in the first only (a
// status in two stages fails validation). Returns {stages, commitmentStageIndex,
// doneStageIndex} via the shared recomputeStageBoundaries.
/**
 * @param {unknown} columns
 * @param {unknown} nameCategory @param {readonly WorkflowText[]|null|undefined} detectedNames
 * @param {WorkflowRank|null|undefined} inferredRank @returns {LiveWorkflow}
 */
function deriveBoardWorkflowDefinition(columns, nameCategory, detectedNames, inferredRank) {
  /** @type {Record<string, unknown>} */
  const nc = Object(nameCategory || {});
  const columnInput = columns || [];
  if (!Array.isArray(columnInput)) throw new TypeError('Board columns must support forEach');
  /** @type {readonly unknown[]} */
  const boardColumns = columnInput;
  const rank = inferredRank || {};
  // hasOwn, not `in` — a status named 'toString'/'constructor'/etc. would otherwise resolve to
  // an inherited Object.prototype method instead of a category string.
  /** @param {object} o @param {string} k */
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  /** @param {string} name */
  const baseCatOf = name => (own(nc, name) ? nc[name] : null) || categorizeStatusForFallback('', name);
  // Commitment-from-order: a board column Jira files under To-Do but ordered AFTER the first
  // committed (active|wait) column is really a post-commitment queue — promote it to 'wait'
  // (the board column index IS the true left→right order). Detected statuses not on the board
  // have no column order, so they're never promoted (baseCatOf fallthrough below).
  /** @type {Record<string, number>} */
  const orderByName = {};
  boardColumns.forEach((col, i) => {
    /** @type {{statusNames?: unknown}} */
    const column = Object(col);
    const statusNames = (col && column.statusNames) || [];
    if (!Array.isArray(statusNames)) throw new TypeError('Column statuses must support forEach');
    /** @type {readonly unknown[]} */
    const names = statusNames;
    names.forEach(nm => {
      const name = String(nm || '').trim();
      if (name && !own(orderByName, name)) orderByName[name] = i;
    });
  });
  /** @type {Record<string, unknown>} */
  const boardCats = {};
  Object.keys(orderByName).forEach(name => { boardCats[name] = baseCatOf(name); });
  const promotedCats = promoteCommittedTodos(boardCats, orderByName).categories;
  /** @param {string} name */
  const catOf = name => own(promotedCats, name) ? promotedCats[name] : baseCatOf(name);
  /** @type {{id: string, name: unknown, category: unknown, statuses: string[]}[]} */
  const stages = [];
  const usedIds = new Set();
  const placed = new Set();   // status names already assigned to a stage (dedupe across columns)
  /** @param {unknown} base */
  const mkId = base => {
    const root = `stage_board_${liveStageIdSlug(base)}`;
    let id = root, n = 2;
    while (usedIds.has(id)) id = `${root}_${n++}`;
    usedIds.add(id);
    return id;
  };
  boardColumns.forEach(col => {
    /** @type {{name?: unknown, statusNames?: unknown}} */
    const column = Object(col);
    const colName = (col && column.name) || 'Column';
    /** @type {string[]} */
    const names = [];
    const statusNames = (col && column.statusNames) || [];
    if (!Array.isArray(statusNames)) throw new TypeError('Column statuses must support forEach');
    /** @type {readonly unknown[]} */
    const members = statusNames;
    members.forEach(nm => {
      const name = String(nm || '').trim();
      if (name && !placed.has(name) && !names.includes(name)) names.push(name);
    });
    /** @type {Map<unknown, string[]>} */
    const byCat = new Map();
    names.forEach(name => {
      const c = catOf(name);
      if (!byCat.has(c)) byCat.set(c, []);
      /** @type {string[]} */ (byCat.get(c)).push(name);
      placed.add(name);
    });
    if (byCat.size <= 1) {
      const cat = byCat.size === 1 ? [...byCat.keys()][0] : 'todo';   // status-less column → 'todo' (refinable)
      stages.push({ id: mkId(colName), name: colName, category: cat, statuses: names });
    } else {
      WORKFLOW_CANON_CATEGORIES.forEach(cat => {
        if (byCat.has(cat)) stages.push({ id: mkId(colName), name: colName, category: cat, statuses: /** @type {string[]} */ (byCat.get(cat)) });
      });
    }
  });
  // Changelog-only statuses: detected in issue history but mapped to no current board
  // column (a renamed/removed column; Jira moves such a status to the board's "Unmapped
  // statuses" while the changelog keeps the historical name). They carry no board column
  // index, so their flow position can't be read off the board. We place each one
  // CATEGORY-FIRST (its canon phase), then by changelog VISIT RANK within that phase — the
  // same ordering the CSV-path seed (deriveDefaultWorkflowDefinition) uses. rank[name] is the
  // average first-visit position across issues (lower = earlier) inferStatusOrderFromTransitions
  // computes. The category clamp is load-bearing, NOT cosmetic: ordering by raw rank alone
  // could push an orphan across a phase boundary (a late-visited wait queue landing BELOW Done,
  // or a 'done'-named orphan landing ABOVE the active stages). The ordering prevents this:
  // CFD outcome projection requires terminal bands after active work. The phase
  // clamp preserves that boundary. An orphan the changelog never visited (no rank — snapshot imports, or
  // a status only ever seen as a never-moved issue's CURRENT status) is placed at the END of its
  // phase window, NOT blindly after Done. Category itself is unchanged (catOf/fallback) — only
  // POSITION is decided here.
  /** @type {string[]} */
  const orphans = [];
  (detectedNames || []).forEach(nm => {
    const name = String(nm || '').trim();
    if (!name || placed.has(name)) return;
    placed.add(name);
    orphans.push(name);
  });
  if (orphans.length) {
    /** @param {string} name */
    const rankOf = name => (own(rank, name) ? rank[name] : Infinity);
    /** @type {readonly unknown[]} */
    const categories = WORKFLOW_CANON_CATEGORIES;
    /** @param {unknown} cat */
    const phaseOf = cat => { const i = categories.indexOf(cat); return i < 0 ? WORKFLOW_CANON_CATEGORIES.length : i; };
    const boardStages = stages.slice();
    // A board stage's anchor = average visit rank of its ranked statuses (Infinity if none were
    // ever visited, e.g. an empty column, so it never anchors an in-phase insertion).
    const anchors = boardStages.map(st => {
      let sum = 0, n = 0;
      st.statuses.forEach(k => { const r = rankOf(k); if (isFinite(r)) { sum += r; n++; } });
      return n ? sum / n : Infinity;
    });
    const boardPhases = boardStages.map(st => phaseOf(st.category));
    /** @param {string} name */
    const mkOrphan = name => ({ id: mkId(name), name, category: catOf(name), statuses: [name] });
    // Insertion slot for an orphan: clamp to its category-phase window among the board stages
    // (lo = after the last EARLIER-phase board stage; hi = before the first LATER-phase one),
    // then WITHIN that window position a ranked orphan after the last in-window board stage whose
    // anchor <= its rank; an unranked orphan goes to the window end (hi). lo > hi means a
    // non-monotonic board (a later phase precedes an earlier one) — keep the orphan upstream of
    // the later phase (hi) so Done can't be un-terminated.
    /** @param {string} name */
    const slotOf = name => {
      const p = phaseOf(catOf(name));
      let lo = 0, hi = boardStages.length;
      for (let i = 0; i < boardStages.length; i++) if (boardPhases[i] < p) lo = i + 1;
      for (let i = boardStages.length - 1; i >= 0; i--) if (boardPhases[i] > p) hi = i;
      if (lo > hi) return hi;
      const r = rankOf(name);
      if (!isFinite(r)) return hi;
      let idx = lo;
      for (let i = lo; i < hi; i++) if (isFinite(anchors[i]) && anchors[i] <= r) idx = i + 1;
      return idx;
    };
    // Decorate + sort so co-located orphans are deterministic: by slot, ranked before unranked,
    // then rank ascending, then detection order. One ordered walk then weaves them into the board
    // stages (no per-index Map; the slot is computed once).
    const decorated = orphans.map((name, i) => ({ name, slot: slotOf(name), r: rankOf(name), i }));
    decorated.sort((a, b) => {
      if (a.slot !== b.slot) return a.slot - b.slot;
      const af = isFinite(a.r), bf = isFinite(b.r);
      if (af !== bf) return af ? -1 : 1;
      if (af && a.r !== b.r) return a.r - b.r;
      return a.i - b.i;
    });
    const finalStages = [];
    let di = 0;
    for (let i = 0; i <= boardStages.length; i++) {
      while (di < decorated.length && decorated[di].slot === i) finalStages.push(mkOrphan(decorated[di++].name));
      if (i < boardStages.length) finalStages.push(boardStages[i]);
    }
    stages.length = 0;
    stages.push(...finalStages);
  }
  return recomputeStageBoundaries({ stages, commitmentStageIndex: 0, doneStageIndex: 0 });
}
// The default label table of the builds before the work item type vocabulary. It describes what
// their saved Snapshots read, so it never follows WORK_ITEM_TYPES.
const LEGACY_GITHUB_LABEL_TYPES = new Map([
  ['bug', 'Bug'], ['task', 'Task'], ['feature', 'Feature'], ['enhancement', 'Feature'], ['epic', 'Epic'],
]);
// Current labels and dated history are separate evidence: no opening is inferred at Created.
/** @param {NormalizedIssue} row @returns {BlockedTime|null} */
function githubBlockedTime(row) {
  const src = /** @type {{blockedReadAt?: unknown, labelEvents?: unknown, state?: unknown}} */ (row.github);
  if (!githubBlockedInstantValid(src.blockedReadAt) || !githubLabelEventsValid(src.labelEvents)) return null;
  const readAt = Date.parse(src.blockedReadAt);
  const completion = getCompletionDate(row);
  if (src.state === 'CLOSED' && (!completion || !Number.isFinite(+completion))) return null;
  if (src.state !== 'OPEN' && src.state !== 'CLOSED') return null;
  const cap = completion && Number.isFinite(+completion) ? Math.min(readAt, +completion) : readAt;
  const active = new Set();
  const names = new Map();
  /** @type {BlockedInterval[]} */
  const intervals = [];
  /** @type {number|null} */
  let start = null;
  let previous = -Infinity;
  // append runs only while an added blocked label holds the episode open, so start is set.
  /** @param {number} end @param {boolean} open */
  const append = (end, open) => { const from = /** @type {number} */ (start); if (from < end) intervals.push({ start: from, end, open }); };
  for (const event of src.labelEvents) {
    const at = Date.parse(event.createdAt);
    if (at < previous || at > readAt || (row.created && at < +row.created)) return null;
    previous = at;
    if (names.has(event.labelId) && names.get(event.labelId) !== event.name) return null;
    names.set(event.labelId, event.name);
    if (!githubIsBlockedLabel(event.name)) continue;
    if (event.kind === 'added') {
      if (active.has(event.labelId)) return null;
      if (!active.size) start = at;
      active.add(event.labelId);
    } else {
      if (!active.delete(event.labelId)) return null;
      if (!active.size) { append(Math.min(at, cap), at > cap); start = null; }
    }
  }
  const currentlyFlagged = (row.labels || []).some(githubIsBlockedLabel);
  if (!!active.size !== currentlyFlagged) return null;
  if (active.size) append(cap, true);
  const totalBlockedMs = intervals.reduce((sum, iv) => sum + iv.end - iv.start, 0);
  return { intervals, totalBlockedMs, totalBlockedDays: totalBlockedMs / MS_PER_DAY,
    timesBlocked: intervals.length, currentlyFlagged };
}
