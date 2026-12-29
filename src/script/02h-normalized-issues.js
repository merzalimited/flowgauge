// Deterministic normalized issue mapping; source orchestration lives in 03c-dataset-exchange.js.
/**
 * @typedef {Readonly<Record<string, unknown>> & {
 *   readonly 'Issue key'?: string|null, readonly 'Issue Key'?: string|null, readonly Key?: string|null,
 *   readonly Summary?: string|null, readonly 'Issue Type'?: string|null, readonly Type?: string|null,
 *   readonly Status?: string|null, readonly 'Status Category'?: string|null, readonly Resolution?: string|null,
 *   readonly Priority?: string|null, readonly Assignee?: string|null, readonly Reporter?: string|null,
 *   readonly 'Project key'?: string|null, readonly 'Project name'?: string|null
 * }} RawIssueRow
 * @typedef {Object} IssueLevelFields
 * @property {number} _idx
 * @property {string} key
 * @property {string|null} parentKey
 * @property {string} summary
 * @property {string} type
 * @property {string} status
 * @property {string} statusCategory
 * @property {string} resolution
 * @property {string} priority
 * @property {string} assignee
 * @property {string} reporter
 * @property {string} project
 * @property {Date|null} created
 * @property {Date|null} resolved
 * @property {Date|null} updated
 * @property {Date|null} statusCategoryChanged
 * @property {string[]} labels
 * @property {string[]} components
 * @property {string[]} sprints
 * @property {number|null} leadTime
 * @property {boolean} leadTimeEndIsFallback
 * @property {boolean} flagged
 * @property {Record<string, unknown>} [github]
 * @typedef {IssueLevelFields & {
 *   _raw: RawIssueRow, timeInStatus: Record<string, number>,
 *   transitions?: {at: number, from: string, to: string, author: string}[], invalidTransitionRows?: number,
 *   flow?: TransitionFlow & {reopenCount?: number, reopened?: boolean, blocked?: unknown, firstDoneMs?: number|null, completionUnavailableReason?: 'pre-issue-done'}
 * }} NormalizedIssue
 * @typedef {Object} IssueMappingDependencies
 * @property {(value: unknown) => Date|null} parseJiraDate
 * @property {(row: RawIssueRow, baseName: string) => string[]} collectMultiValue
 * @property {(row: IssueLevelFields) => void} computeLeadTime
 * @property {(label: string) => boolean} githubIsBlockedLabel
 * @property {(labels: string[], map: ReadonlyMap<string, string>|null) => string} githubTypeFromLabels
 * @property {ReadonlyMap<string, string>|null} githubLabelTypes
 */

/**
 * @param {RawIssueRow} src
 * @param {number} idx
 * @param {IssueMappingDependencies} deps
 * @returns {IssueLevelFields}
 */
function mapNormalizedIssueFields(src, idx, deps) {
  /** @type {string|null} */
  let parentKey = null;
  for (const field of ['Parent key', 'Parent', 'Custom field (Epic Link)', 'Epic Link']) {
    const value = src[field];
    if (typeof value !== 'string') continue;
    const key = value.trim();
    // Jira's Parent cell may contain an internal numeric ID rather than a key.
    if (!key || (field === 'Parent' && /^\d+$/.test(key))) continue;
    parentKey = key;
    break;
  }
  /** @type {IssueLevelFields} */
  const norm = {
    _idx: idx,
    key: src['Issue key'] || src['Issue Key'] || src['Key'] || '',
    parentKey,
    summary: src['Summary'] || '',
    type: src['Issue Type'] || src['Type'] || '',
    status: src['Status'] || '',
    statusCategory: src['Status Category'] || '',
    resolution: src['Resolution'] || '',
    priority: src['Priority'] || '',
    assignee: src['Assignee'] || '',
    reporter: src['Reporter'] || '',
    project: src['Project key'] || src['Project name'] || '',
    created: deps.parseJiraDate(src['Created']),
    resolved: deps.parseJiraDate(src['Resolved']),
    updated: deps.parseJiraDate(src['Updated']),
    statusCategoryChanged: deps.parseJiraDate(src['Status Category Changed']),
    labels: deps.collectMultiValue(src, 'Labels'),
    components: deps.collectMultiValue(src, 'Component'),
    sprints: deps.collectMultiValue(src, 'Sprint'),
    leadTime: null, leadTimeEndIsFallback: false, flagged: false,
  };
  deps.computeLeadTime(norm);
  const flaggedField = src['Custom field (Flagged)'] || src['Flagged'] || '';
  norm.flagged = String(flaggedField).trim().toLowerCase() === 'impediment';
  // Adapter metadata is an object; a CSV column named github must remain a plain cell.
  // Only GitHub items without a native type take their type from labels.
  if (src.github && typeof src.github === 'object') {
    // The existing object gate proves only the envelope, not fields or validated values.
    norm.github = /** @type {Record<string, unknown>} */ (src.github);
    norm.flagged = norm.labels.some(deps.githubIsBlockedLabel);
    if (!norm.type) norm.type = deps.githubTypeFromLabels(norm.labels, deps.githubLabelTypes);
  }
  return norm;
}

/**
 * @param {readonly RawIssueRow[]} rows
 * @param {(src: RawIssueRow, idx: number) => IssueLevelFields} mapFields
 * @returns {NormalizedIssue[]}
 */
function mapSnapshotRows(rows, mapFields) {
  return rows.map((row, idx) => {
    const norm = Object.assign(mapFields(row, idx), {
      timeInStatus: /** @type {Record<string, number>} */ ({}), _raw: row,
    });
    // Keep invalid stored durations for the existing honesty detectors.
    const tisField = row['Custom field ([CHART] Time in Status)'];
    if (tisField && String(tisField).trim()) {
      const parts = String(tisField).split('_*|*_');
      parts.forEach(p => {
        const fields = p.split('_*:*_');
        if (fields.length === 3) {
          const id = fields[0];
          const ms = parseInt(fields[2]);
          if (!isNaN(ms)) norm.timeInStatus[id] = ms;
        }
      });
    }

    return norm;
  });
}

// The issue a status-change row belongs to; '' when it names none, so no item can be built from it.
/** @param {RawIssueRow} row @returns {string} */
function transitionRowKey(row) {
  return String(row['Issue key'] || row['Issue Key'] || row['Key'] || '').trim();
}

/**
 * @param {readonly RawIssueRow[]} rows
 * @param {{mapIssueLevelFields: (src: RawIssueRow, idx: number) => IssueLevelFields,
 *   parseJiraDate: (value: unknown) => Date|null}} deps
 * @returns {NormalizedIssue[]}
 */
function mapTransitionRows(rows, deps) {
  /** @type {Map<string, RawIssueRow[]>} */
  const groups = new Map();   // Key → [rawRow, …], first-seen order preserved
  rows.forEach(row => {
    const key = transitionRowKey(row);
    if (!key) return;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  });

  let idx = 0;
  /** @type {NormalizedIssue[]} */
  const result = [];
  groups.forEach((rowsForKey, key) => {
    const first = rowsForKey[0];
    /** @type {{at: number, from: string, to: string, author: string}[]} */
    const trans = [];
    const norm = Object.assign(deps.mapIssueLevelFields(first, idx++), {
      timeInStatus: {}, transitions: trans, invalidTransitionRows: 0, _raw: first,
    });
    // Group key is already trimmed (see grouping above); mapIssueLevelFields set
    // the raw per-row Key cell value, so override with the canonical trimmed group
    // key. Don't "simplify" this apparent double-assignment away — the trim is
    // load-bearing for the group join, and is intentionally NOT applied on the
    // snapshot path (which preserves whatever the Key cell contained).
    norm.key = key;

    // Collect the transition timeline. Skip rows whose Status Transition.* cells
    // are blank (zero-transition issues, or a stray export artefact). The engine
    // re-sorts internally, but we sort here too so norm.transitions is canonical.
    rowsForKey.forEach(r => {
      const at = deps.parseJiraDate(r['Status Transition.date']);
      const fromS = String(r['Status Transition.from'] || '').trim();
      const toS = String(r['Status Transition.to'] || '').trim();
      if (at && (fromS || toS)) {
        trans.push({ at: +at, from: fromS, to: toS, author: String(r['Status Transition.authorDisplayName'] || '').trim() });
      } else if (String(r['Status Transition.date'] || '').trim() || fromS || toS) {
        norm.invalidTransitionRows++;
      }
    });
    trans.sort((a, b) => a.at - b.at);
    result.push(norm);
  });
  return result;
}


/** @param {RawIssueRow} row @param {string} baseName @returns {string[]} */
function collectMultiValue(row, baseName) {
  /** @type {string[]} */
  const values = [];
  Object.keys(row).forEach(k => {
    // Match the exact base header OR PapaParse's numeric duplicate suffix only
    // (`Labels`, `Labels_1`, `Labels_2` — how it de-dupes repeated identical
    // headers). The old space-prefix / bare-underscore branches were over-broad:
    // they folded a DISTINCT column into the dimension (e.g. `Sprint Name` →
    // sprints), distorting a filter. Anchor to base + `_<digits>` only.
    const suffix = k.startsWith(baseName + '_') ? k.slice(baseName.length + 1) : null;
    if (k === baseName || (suffix !== null && /^\d+$/.test(suffix))) {
      const v = row[k];
      if (v && String(v).trim()) values.push(String(v).trim());
    }
  });
  return values;
}

// The canonical "completion date" for a row: Resolved when present, else Status
// Category Changed (the done-transition date). Resolved is sparse on many Jira
// boards — under 20% on some exports — so the SCC fallback keeps SCC-only
// completions from being silently dropped. This ONE rule must stay in lockstep
// across every consumer: getCompleted()'s acceptance gate, Throughput / Monte
// Carlo bucketing, the Lead/Cycle scatter x-positions, the bug-cadence "Closed"
// series + "Closed" tile, computeLeadTime's end date, the transition flow engine's
// `end`, the missing-data banner's completed-in-dataset count, and the item-detail
// copy. Returns a Date or null.
//
// CAVEAT for whole-dataset callers: a NON-completed row can still carry a
// statusCategoryChanged (the timestamp of its last status-CATEGORY move, e.g.
// To Do → In Progress), which is NOT a completion. So a caller that maps over
// rows that aren't already a completed cohort (e.g. cfdDailyBuckets' departure
// pool) must gate on Done-category itself before trusting the SCC fallback.
//
// TIMELINE IMPORTS: a transition/live row (row.flow set) anchors on the engine's
// completion = the FIRST entry into a Done-category status (firstDoneEntryMs) — the
// ActionableAgile / JiraMetrics canon, which OVERRIDES a lagging Resolved and the
// last-category-move SCC. This is the same "row.flow present ⇒ trust the timeline"
// precedence getCycleTime / getActiveTime use. flow.completedMs already folds in the
// Resolved/SCC fallbacks (it IS the flow's `end`); it's null for a not-yet-Done row, so
// we then fall through to the legacy Resolved/SCC (a WIP/abandoned flow row keeps its
// prior value — callers still gate on Done themselves per the caveat above). A Project
// pre-issue Done opening with no reliable later completion explicitly blocks that fallback.
// Snapshot /
// [CHART] imports (no flow) are byte-for-byte unchanged.
/**
 * @typedef {{resolved?: Date|null, statusCategoryChanged?: Date|null, updated?: Date|null,
 *   flow?: {completedMs: number|null, completionUnavailableReason?: 'pre-issue-done'}|null}} IssueCompletionDates
 * @param {IssueCompletionDates} row
 * @returns {Date|null}
 */
function getCompletionDate(row) {
  if (row.flow?.completionUnavailableReason === 'pre-issue-done') return null;
  if (row.flow && row.flow.completedMs != null) return new Date(row.flow.completedMs);
  return row.resolved || row.statusCategoryChanged || null;
}

// The completion date, else the row's Updated date, else null: the date a cancelled
// item left the board. A cancelled item can carry neither Resolved nor Status Category
// Changed (a transition export without that column), and with no date it would never
// leave the cumulative flow pool or reach the abandoned chart. Callers gate on the
// cohort themselves, as with getCompletionDate: for a row still in progress Updated is
// only its last edit. The abandoned-rate trend dates its completed rows here too, so
// both sides of the rate share one chain; every other completion (getCompleted,
// Throughput, the cumulative flow Done line) takes getCompletionDate with no fallback.
/** @param {IssueCompletionDates} row @returns {Date|null|undefined} */
function getCompletionDateOrUpdated(row) {
  return getCompletionDate(row) || row.updated;
}

// True when the completion instant is strictly earlier than Created: a source-data fault, not a duration.
/** @param {IssueCompletionDates & {created: Date|null}} row @returns {boolean} */
function completionPrecedesCreated(row) {
  const endTs = getCompletionDate(row);
  return !!(row.created && endTs && +endTs < +row.created);
}

// Lead Time: the full time on the calendar from Created → Resolved (or Status Category
// Changed as a fallback). Simple elapsed time from ticket creation to resolution — no
// sub-setting, no active/waiting distinction. The SCC fallback covers Done
// tickets whose Resolved field was never populated (a common Jira hygiene gap);
// leadTimeEndIsFallback records that we used it. Factored out of the two build
// paths so this metric definition stays in lockstep across both AND can be
// RE-RUN after a late date mutation — the transition WIP-fallback in
// normalizeRows() writes statusCategoryChanged after build, then calls this to
// refresh leadTime (which was computed at build time, before that date existed).
// A completion earlier than Created gives no Lead Time (null, never negative, never zero);
// equal instants give 0.
/** @param {IssueCompletionDates & {created: Date|null, leadTime: number|null, leadTimeEndIsFallback: boolean}} norm */
function computeLeadTime(norm) {
  const endTs = getCompletionDate(norm);
  if (norm.created && endTs && !completionPrecedesCreated(norm)) {
    norm.leadTime = (+endTs - +norm.created) / (1000 * 60 * 60 * 24);
    norm.leadTimeEndIsFallback = !norm.resolved;
  } else {
    norm.leadTime = null;
    norm.leadTimeEndIsFallback = false;
  }
}

// SOURCE SEMANTICS BELONG TO THE ROW. A GitHub Project card carries its own source
// metadata — written once by githubProjectToSnapshot and re-validated field by field on every
// snapshot restore by githubStoredSource, so its presence here already means "validated". The
// source-sensitive resolvers discriminate on THIS, never on state.githubProject:
// the dataset-level Project owns the board's UI and its Status options, not a row's metric
// identity. Project metadata going missing is corruption, not a silent conversion of the issue
// back to Jira semantics — that would re-date and re-classify the whole board. A row without
// it is a Jira row and every legacy arm below stays byte-for-byte as it was.
/**
 * @template {{github?:unknown}} T
 * @param {T} row
 * @returns {row is T & {github: NonNullable<T['github']>}}
 */
function isGithubRow(row) {
  return row.github != null;
}

/** @param {Partial<Pick<NormalizedIssue, 'github'|'status'|'transitions'>>} row @returns {boolean} */
function isGithubAddedClosed(row) {
  return isGithubRow(row) && row.github.state === 'CLOSED' && !row.github.unrecordedStatus
    && ((row.status !== undefined && row.status !== '') || row.github.addedClosed === true)
    && row.transitions !== undefined && row.transitions.length === 0;
}

/** @param {unknown} name @returns {boolean} */
function githubIsBlockedLabel(name) {
  return typeof name === 'string' && name.trim().toLowerCase() === 'blocked';
}
// A label carrying one of these prefixes names its type in the remainder (`type:docs`, `kind/cleanup`).
const GITHUB_TYPE_LABEL_PREFIXES = ['type:', 'kind/'];
/**
 * @typedef {{mapping: ReadonlyMap<string, string>|null, defaults: ReadonlyMap<string, string>,
 *   explicitPrecedence: boolean}} GithubIssueLabelConfig
 * @param {{legacyLabelDefaults?: unknown, explicitLabelPrecedence?: unknown}|null|undefined} projectFlags
 * @param {ReadonlyMap<string, string>|null} mapping
 * @param {ReadonlyMap<string, string>} currentDefaults
 * @param {ReadonlyMap<string, string>} legacyDefaults
 * @returns {GithubIssueLabelConfig}
 */
function githubIssueLabelConfig(projectFlags, mapping, currentDefaults, legacyDefaults) {
  return {
    mapping,
    defaults: projectFlags && projectFlags.legacyLabelDefaults ? legacyDefaults : currentDefaults,
    explicitPrecedence: projectFlags?.explicitLabelPrecedence !== false,
  };
}

// The type one label names, or '' when it names none. `mapping` (a Map of trimmed, lower-cased
// label → type name, or null for the defaults alone) is consulted first, and a stored '' there
// means "not a type". Otherwise the default table, then a `type:` / `kind/` prefix whose
// remainder is looked up in the table or else used as written with its first character
// upper-cased. Map lookups only, so a label named `__proto__` or `constructor` names no type, and
// the page's reserved missing-Type name "(none)", in any casing, names no type either.
/** @param {string} label @param {GithubIssueLabelConfig} config @returns {string} */
function githubLabelTypeOfWithConfig(label, config) {
  const type = githubLabelTypeAsWrittenWithConfig(label, config);
  return type.toLowerCase() === '(none)' ? '' : type;
}

/** @param {string} label @param {GithubIssueLabelConfig} config @returns {string} */
function githubLabelTypeAsWrittenWithConfig(label, config) {
  const trimmed = label.trim();
  const key = trimmed.toLowerCase();
  const { mapping, defaults } = config;
  const mapped = mapping?.get(key);
  if (mapped !== undefined) return mapped;
  const hit = defaults.get(key);
  if (hit) return hit;
  const prefix = GITHUB_TYPE_LABEL_PREFIXES.find(p => key.startsWith(p));
  if (!prefix) return '';
  const rest = trimmed.slice(prefix.length).trim();
  if (!rest) return '';
  return defaults.get(rest.toLowerCase()) || rest[0].toUpperCase() + rest.slice(1);
}

// Fresh reads let an effective explicit type outrank only unmapped bare GitHub starters.
// Restored false-mode Snapshots keep the union of all label types they were saved under.
/** @param {readonly string[]} labels @param {GithubIssueLabelConfig} config @returns {Set<string>} */
function githubLabelTypeSetWithConfig(labels, config) {
  const explicit = config.explicitPrecedence && labels.some(label => {
    const key = label.trim().toLowerCase();
    return GITHUB_TYPE_LABEL_PREFIXES.some(prefix => key.startsWith(prefix)) && githubLabelTypeOfWithConfig(label, config);
  });
  /** @type {Set<string>} */
  const types = new Set();
  labels.forEach(label => {
    const key = label.trim().toLowerCase();
    if (explicit && (key === 'bug' || key === 'enhancement') && !(config.mapping && config.mapping.has(key))) return;
    const type = githubLabelTypeOfWithConfig(label, config);
    if (type) types.add(type);
  });
  return types;
}

// The type an item with no native issue type takes from its labels: EXACTLY one named type, else
// '' — no match, or two different ones, is genuinely unknown and stays unknown, never a guess.
/** @param {readonly string[]} labels @param {GithubIssueLabelConfig} config @returns {string} */
function githubTypeFromLabelsWithConfig(labels, config) {
  const types = githubLabelTypeSetWithConfig(labels, config);
  return types.size === 1 ? [...types][0] : '';
}

/**
 * @typedef {{inputFormat: 'snapshot'|'transitions', slashDateOrder: SlashDateOrder,
 *   github: GithubIssueLabelConfig}} IssueImportContext
 * @param {IssueImportContext} context
 * @returns {IssueMappingDependencies}
 */
function issueMappingDependencies(context) {
  return {
    parseJiraDate: value => parseJiraDateWithOrder(value, context.slashDateOrder),
    collectMultiValue,
    computeLeadTime,
    githubIsBlockedLabel,
    githubTypeFromLabels: labels => githubTypeFromLabelsWithConfig(labels, context.github),
    githubLabelTypes: context.github.mapping,
  };
}

/** @param {readonly RawIssueRow[]} rows @param {IssueImportContext} context @returns {NormalizedIssue[]} */
function mapImportedIssueRows(rows, context) {
  const deps = issueMappingDependencies(context);
  /** @param {RawIssueRow} src @param {number} idx */
  const mapFields = (src, idx) => mapNormalizedIssueFields(src, idx, deps);
  return context.inputFormat === 'transitions'
    ? mapTransitionRows(rows, { mapIssueLevelFields: mapFields, parseJiraDate: deps.parseJiraDate })
    : mapSnapshotRows(rows, mapFields);
}

// The status-change rows with no key, mapped one per row. They join no item and no count: how many issues
// they stand for is unknowable, so they serve only as evidence that a figure is missing some.
// The category map is built from keyed rows, so a status only a keyless row has is read by its name here.
/** @param {readonly RawIssueRow[]} rows @param {IssueImportContext} context @returns {NormalizedIssue[]} */
function mapKeylessTransitionRows(rows, context) {
  return mapImportedIssueRows(rows.filter(row => !transitionRowKey(row)), { ...context, inputFormat: 'snapshot' })
    .map(row => inferCategoryForStatus(row.statusCategory, row.status, null).category === 'done' ? { ...row, statusCategory: 'Done' } : row);
}
