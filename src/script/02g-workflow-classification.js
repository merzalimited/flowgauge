// Pure workflow inference, ordering and projection; _deaccent comes from 02f.
/**
 * @typedef {string|null|undefined} WorkflowText
 * @typedef {string|number} WorkflowKey
 */
/** @template [C=string|undefined] @typedef {Readonly<Record<string, C>>} WorkflowCategories */
/** @typedef {Readonly<Record<string, number>>} WorkflowRank */
/** @template [C=string|undefined] @template [N=string] @typedef {{id: string, name: N, category: C, statuses: readonly WorkflowKey[]}} WorkflowStage */
/** @template [C=string|undefined] @template [N=string] @typedef {{stages: readonly WorkflowStage<C, N>[], commitmentStageIndex: number, doneStageIndex: number}} WorkflowDefinition */
/** @typedef {{stages: readonly {id?: unknown, name: unknown, category: unknown, statuses: readonly unknown[]}[], commitmentStageIndex?: unknown, doneStageIndex?: unknown}} LiveWorkflow */
/** @typedef {LiveWorkflow & {stages: readonly {id?: unknown, name: string, category: FlowCategory, statuses: readonly unknown[]}[]}} ValidatedWorkflow */
/** @template [C=string|undefined] @typedef {{stages?: readonly {category: C, statuses: readonly unknown[]}[]|null}} WorkflowProjection */
/**
 * @typedef {{category: FlowCategory|undefined, confidence: 'high'|'medium'|'low'|'none', source: 'column'|'id'|'name'|'degrade', flag: boolean}} WorkflowInference
 */

// Map Jira's Status Category column value to one of our internal categories.
// Jira uses a small fixed set: "To Do", "In Progress" (sometimes serialised as
// "Indeterminate"), and "Done". Returns null when the value is unrecognised so
// the caller can layer a name-pattern fallback before settling on the final
// 'active' default — see categorizeStatusForFallback below.
/** @param {WorkflowText} jiraCategory @returns {'todo'|'active'|'done'|null} */
function mapJiraStatusCategory(jiraCategory) {
  const norm = (jiraCategory || '').trim().toLowerCase();
  if (norm === 'to do' || norm === 'new') return 'todo';
  if (norm === 'done' || norm === 'complete') return 'done';
  if (norm === 'in progress' || norm === 'indeterminate') return 'active';
  return null;
}

// Name-pattern fallback for the Status-column detection path. When a
// row's Status Category cell is blank (older exports, malformed CSVs), the
// Status name itself is usually enough signal to pick a sensible category for
// the common cases. Stays conservative: only matches well-known names; anything
// else still falls through to 'active' (the wrong-active-is-loud-not-silent
// design principle from the spec).
// Jira's RESERVED system status IDs are empirically stable across Cloud instances. This map
// covers all three categories — todo (1, 4), active (3), and done (5, 6) — so a
// TiS-only CSV that exposes those reserved IDs without names gets labelled and
// categorised across the workflow, not just on the backlog end. Without this,
// ID 3 ("In Progress") and ID 5/6 ("Resolved"/"Closed") would all default to
// 'active' for lack of better signal, which silently mis-categorises the Done
// end of the workflow and breaks Cycle Time math. (Custom IDs like 10000/10001
// are NOT seeded — see the map's comment — and show as their numeric ID.)
//
// Used in two places in normalizeRows:
//   1. Seeds state.statusIdNames so the override panel shows real names for
//      these IDs instead of the bare numeric ID
//   2. Seeds state.statusCategoriesById so getCycleTime / getActiveTime /
//      Flow Efficiency all work without any user configuration on vanilla
//      Jira workflows
//
// User overrides via the Workflow Status Categories panel always win — this
// map only fills in defaults for IDs the user hasn't touched. Localised names
// ("In Entwicklung" on a German Jira) or renamed defaults are handled by the
// override UI.
// Map a numeric Jira status id → its standard name + category, so a [CHART] Time in
// Status snapshot (which stores IDs, not names — and Jira's CSV has no id→name legend)
// can still label the common ones with zero user input. IDs 1/3/4/5/6 are Jira's
// RESERVED classic-workflow statuses (stable across every instance — see FIXTURES.md
// §1, sourced from Atlassian). IDs 10000/10001 were DROPPED:
// they are NOT reserved — only the ids the FIRST custom statuses ("To Do"/"Done")
// COMMONLY get in a default software project — so seeding them risked a confidently
// WRONG name+category on an instance that assigned them to something else, instead of
// an honest bare numeric ID that prompts mapping. Now a custom id (10000/10001 included)
// shows as its numeric ID unless the backlog fingerprint inference names it, until the Jira
// API resolves it, matching what Atlassian actually
// guarantees and how every other custom id already
// behaves. Custom statuses on a TiS snapshot are otherwise unnameable from a CSV —
// use a transition (name-keyed) export or connect to Jira live.
// Inherited table entries can yield an undefined category; preserve that legacy lookup.
/** @type {Readonly<Record<string, {name: string, category: FlowCategory|undefined}>>} */
const JIRA_SYSTEM_DEFAULT_STATUSES = {
  '1':     { name: 'Open',        category: 'todo'   },  // reserved
  '3':     { name: 'In Progress', category: 'active' },  // reserved
  '4':     { name: 'Reopened',    category: 'todo'   },  // reserved
  '5':     { name: 'Resolved',    category: 'done'   },  // reserved
  '6':     { name: 'Closed',      category: 'done'   },  // reserved
};

// The status-NAME half of the legacy cancelled union (lowercased input).
// Shared by categorizeStatusForFallback (the category-seed default) and
// abandonedByName (the isCancelled delivered-exclusion) so the two sets can
// never drift: the abandoned category default below is delivered-invariant
// ONLY because it matches this exact set.
/** @param {string} lowerName @returns {boolean} */
function isCancelledStatusName(lowerName) {
  return lowerName === 'cancelled' || lowerName === 'canceled' || lowerName.includes('abandon')
    // Localized cancelled-status NAMES. German Jira keeps the
    // "Status" header in English, so row.status carries the localized VALUE even on an
    // otherwise-German export — without these roots an "Abgebrochen" leaks into Done
    // (throughput + delivered-green CFD). Substring roots cover inflections; none appear
    // in any English status, so the FIXED isCancelled union (and isCompleted) stay
    // byte-identical on English data (proven by the false-positive guard test).
    || lowerName.includes('annul')      // FR annulé/annulée, IT annullato/annullata
    || lowerName.includes('cancelad')   // ES/PT cancelado/cancelada
    || lowerName.includes('anulad')     // ES/PT anulado/anulada
    || lowerName.includes('abgebroch')  // DE abgebrochen
    || lowerName.includes('storn');     // DE storniert/Stornierung
}

// ── NAME-PATTERN inference vocabulary (rung 4 of inferCategoryForStatus) ───────
// Jira does NOT categorise a status by its NAME — category is a per-status property an
// admin sets, and the CSV carries only the name. So EVERY entry here is CONVENTION, not
// canon: a name match earns at most LOW confidence, and a genuinely AMBIGUOUS name
// (review/qa/test → could be active or a wait queue; deployed/complete → could be mid-
// pipeline) resolves at MEDIUM with a FLAG so the onboarding review surfaces it rather
// than silently bucketing. WHOLE-NAME match (de-accented), mirroring the old anchored
// regex, so a substring can't mis-bucket ("Code Complete" matches nothing → honest
// degrade, never a silent 'done'). English roots only here; localized roots land with
// the fixture that proves them (the abandoned set already localizes via
// isCancelledStatusName). Resolution order is fixed and tested:
//   abandoned → done → done-candidate → wait → active-ambiguous → active → todo → degrade.
const STATUS_NAME_DONE        = new Set(['done', 'closed', 'resolved', 'released', 'shipped']);
const STATUS_NAME_DONE_AMBIG  = new Set(['deployed', 'complete', 'completed']);
const STATUS_NAME_WAIT        = new Set(['waiting', 'wait', 'blocked', 'on hold', 'hold', 'awaiting',
  'pending', 'paused', 'queue', 'queued', 'ready for qa', 'ready for review', 'ready for release',
  'ready for deploy', 'ready for deployment']);
const STATUS_NAME_ACTIVE_AMBIG = new Set(['review', 'in review', 'code review', 'qa', 'test', 'testing', 'verify', 'verification']);
// Unambiguously active development states — categorise as active at LOW confidence with
// NO flag (the symmetric counterpart of STATUS_NAME_TODO/_DONE). Without this set these
// common names fell through to the degrade rung and got flagged, so a column-less export
// of a stock board would noisily mark "In Progress" as "worth a glance".
const STATUS_NAME_ACTIVE      = new Set(['in progress', 'in development', 'in dev', 'development', 'developing',
  'doing', 'wip', 'in work', 'in implementation', 'implementing', 'building', 'coding', 'started']);
const STATUS_NAME_TODO        = new Set(['backlog', 'to do', 'todo', 'new', 'open', 'ready', 'ready for dev',
  'ready for development', 'selected', 'selected for development', 'triage', 'refinement']);

// THE single status → category resolver (supersedes the old categorizeStatusForFallback
// branch soup). Returns { category, confidence, source, flag }:
//   category   one of todo|active|wait|done|abandoned
//   confidence high | medium | low | none  (drives the onboarding review card)
//   source     column | id | name | degrade
//   flag       true ⇒ "surface for review" (an ambiguous or no-signal guess)
// Only the two ADMIN-SET signals in a CSV — a populated Status Category COLUMN and a
// RESERVED status id — earn high/medium; every NAME match is convention (low/medium).
//
// The DEGRADE default is 'active' (NOT todo) ON PURPOSE: an unknown status kept active
// over-reports Cycle (shows the work as SLOWER), which is the loud, honest error —
// degrading to todo would SUBTRACT its time and silently UNDER-report Cycle/Active/Flow-
// Efficiency, the "makes you look good" anti-pattern Vacanti warns against. The flag makes
// the guess visible without faking a flattering number. (Flipping the default to
// todo+exclude is a possible future OWNER decision, not a silent default.)
/** @param {WorkflowText} jiraCategory @param {WorkflowText} statusName @param {WorkflowKey|null|undefined} statusId @returns {WorkflowInference} */
function inferCategoryForStatus(jiraCategory, statusName, statusId) {
  const name = _deaccent((statusName || '').trim().toLowerCase());
  // 1. Terminal-but-NOT-delivered names → abandoned, BEFORE the column. Jira files
  //    cancelled-type statuses under Done; mirroring that painted waste as delivery.
  //    isCancelledStatusName is the SHARED set (abandonedByName's
  //    STATUS half) — every such row is already isCancelled, so delivered/throughput/
  //    lead/MC are invariant; only the category surface moves. Convention → low + flag.
  //    Deliberately NOT discard*/rejected* (a real rework queue) nor "won't do" (not in
  //    the fixed isCancelled union — re-categorising it would orphan its rows).
  if (isCancelledStatusName(name)) return { category: 'abandoned', confidence: 'low', source: 'name', flag: true };
  // 2. Populated Status Category column — the ONE admin-set category signal in a CSV.
  const col = mapJiraStatusCategory(jiraCategory);
  if (col != null) return { category: col, confidence: 'high', source: 'column', flag: false };
  // 3. Reserved Jira system status id (1/3/4/5/6) — empirically stable across Cloud
  //    instances (FIXTURES.md). Medium, not high: it's stability, not an Atlassian spec.
  if (statusId != null && JIRA_SYSTEM_DEFAULT_STATUSES[statusId]) {
    return { category: JIRA_SYSTEM_DEFAULT_STATUSES[statusId].category, confidence: 'medium', source: 'id', flag: false };
  }
  // 4. Name-pattern convention (blank column, custom / team-managed names). Whole-name,
  //    fixed order. The fingerprint "To Do (inferred)" carries no real name, so it is
  //    promoted to todo by its caller, not here.
  if (STATUS_NAME_DONE.has(name))         return { category: 'done',   confidence: 'low',    source: 'name', flag: false };
  if (STATUS_NAME_DONE_AMBIG.has(name))   return { category: 'done',   confidence: 'medium', source: 'name', flag: true  };
  if (STATUS_NAME_WAIT.has(name))         return { category: 'wait',   confidence: 'low',    source: 'name', flag: false };
  if (STATUS_NAME_ACTIVE_AMBIG.has(name)) return { category: 'active', confidence: 'medium', source: 'name', flag: true  };
  if (STATUS_NAME_ACTIVE.has(name))       return { category: 'active', confidence: 'low',    source: 'name', flag: false };
  if (STATUS_NAME_TODO.has(name))         return { category: 'todo',   confidence: 'low',    source: 'name', flag: false };
  // 5. No signal at all (unrecognised name, or a custom TiS id with no name) → keep active
  //    (loud over-report, see above) and flag for review. Common active names are caught
  //    by STATUS_NAME_ACTIVE above, so this does not false-flag "In Progress" et al.
  return { category: 'active', confidence: 'none', source: 'degrade', flag: true };
}

// Category-only wrapper for the name-keyed detection call site (no reserved-id linkage
// there — names aren't numeric ids). Byte-identical category to the prior implementation
// for every input the existing fixtures hit (they are Status-Category-column driven); the
// new vocabulary (wait roots, done/active-ambiguous, broader todo set) only changes
// blank-column / custom-name boards, and only adds flags elsewhere.
/** @param {WorkflowText} jiraCategory @param {WorkflowText} statusName @returns {FlowCategory|undefined} */
function categorizeStatusForFallback(jiraCategory, statusName) {
  return inferCategoryForStatus(jiraCategory, statusName, null).category;
}

// ─── ORDERED WORKFLOW DEFINITION ───────────────────────────────────────
// An ordered list of stages — each {name, category, statuses:[key…]}, plus a
// commitment and a done boundary — is the reliable source of flow semantics
// (Jira's coarse 3-bucket category isn't). The flat state.statusCategoriesById
// map every consumer already reads is DERIVED from it (deriveStatusCategoriesFrom-
// Stages), so the projection preserves categories. The default seed uses one
// stage per detected status, ordered by category, the user-owned phase backbone, then
// the changelog order within a category, and exposes that order via state.stageIndexOf
// for the "Time in status" list; the
// editor (merge/reorder/rename stages, move the commitment/done boundaries) and the
// multi-band CFD build on it.
/** @type {readonly (string|undefined)[]} */
const WORKFLOW_CANON_CATEGORIES = ['todo', 'active', 'wait', 'done', 'abandoned'];

// Infer the typical left→right order of statuses FROM THE CHANGELOG: a status's
// rank = its average first-visit position across every item's status sequence.
// Jira's coarse category says "In Progress" and "In Review" are both in-progress
// but NOT which comes first; the transition history does (items pass through In
// Progress earlier on average), so this is what lets us order WITHIN a category.
// Robust to occasional rework (an In Review→In Progress bounce) by averaging.
// Returns { statusName: rank } (lower = earlier); empty for snapshot imports
// (no timeline) — those fall back to detection order. Reads r.transitions, which
// is built before this runs (row.flow is computed later, so we don't use it here).
/** @param {readonly {transitions?: readonly {at: Date|number, from?: WorkflowText, to?: WorkflowText}[]|null}[]|null|undefined} rows @returns {Record<string, number>} */
function inferStatusOrderFromTransitions(rows) {
  /** @type {Map<string, number>} */
  const sum = new Map();
  /** @type {Map<string, number>} */
  const cnt = new Map();
  (rows || []).forEach(r => {
    const trs = r.transitions;
    if (!trs || !trs.length) return;
    const sorted = [...trs].sort((a, b) => (+a.at) - (+b.at));
    const seq = [sorted[0].from, ...sorted.map(t => t.to)];
    const seen = new Set();
    let pos = 0;
    seq.forEach(s => {
      if (s == null || s === '' || seen.has(s)) return;  // first visit per item only
      seen.add(s);
      sum.set(s, (sum.get(s) || 0) + pos);
      cnt.set(s, (cnt.get(s) || 0) + 1);
      pos++;
    });
  });
  /** @type {Record<string, number>} */
  const rank = {};
  // Each accumulated status has a count from the same first-visit pass.
  sum.forEach((total, s) => { rank[s] = total / /** @type {number} */ (cnt.get(s)); });
  return rank;
}

// PURE. Commitment-from-order categoriser. Jira's coarse Status Category can't tell that a
// status it files under To-Do is actually MID-workflow — a "Ready for QA"/"Ready for Release"
// handoff queue that sits AFTER work has started. If we know the true left→right order (live
// board column index, or the changelog visit rank inferStatusOrderFromTransitions gives), a
// 'todo' status positioned after the first committed (active|wait) status is really
// post-commitment, so we promote it to 'wait' (a queue, not active work — keeps Active
// Time / Flow Efficiency stable while correctly counting the item as in-flight for WIP / CFD
// / aging). orderByKey maps a status key → its position; the category/order key spaces must
// match (both status NAMES on the live + transition paths). A status with no order entry, or
// at/before the first work status, is left alone; if no active|wait status has a known order
// there's nothing to anchor commitment on → no-op (so a snapshot import with no timeline,
// whose order map is empty, is unchanged). Returns the (possibly cloned) map + the promoted
// keys; the original is never mutated. The seed-time refinement — a persisted user edit still
// wins (loadPersistedWorkflowDefinition supersedes the default this feeds).
/** @template C @param {WorkflowCategories<C>} categoryByKey @param {WorkflowRank|null|undefined} orderByKey @returns {{categories: WorkflowCategories<C|'wait'>, promoted: string[]}} */
function promoteCommittedTodos(categoryByKey, orderByKey) {
  const order = orderByKey || {};
  // hasOwn, not the `in` operator: a status literally named 'toString'/'constructor'/etc.
  // would otherwise read an inherited Object.prototype method as its "order" (NaN poisons
  // firstWorkOrder). Object.keys gives own-enumerable keys only, so a real own 'toString'
  // status key IS still processed correctly.
  /** @param {string} k */
  const has = k => Object.prototype.hasOwnProperty.call(order, k);
  let firstWorkOrder = Infinity;
  Object.keys(categoryByKey).forEach(k => {
    const c = categoryByKey[k];
    if ((c === 'active' || c === 'wait') && has(k)) firstWorkOrder = Math.min(firstWorkOrder, order[k]);
  });
  if (firstWorkOrder === Infinity) return { categories: categoryByKey, promoted: [] };
  /** @type {Record<string, C|'wait'>} */
  const out = { ...categoryByKey };
  /** @type {string[]} */
  const promoted = [];
  Object.keys(categoryByKey).forEach(k => {
    if (categoryByKey[k] === 'todo' && has(k) && order[k] > firstWorkOrder) {
      out[k] = 'wait';
      promoted.push(k);
    }
  });
  return { categories: out, promoted };
}

// Seed an ordered definition from the final category map ({...inferred,...overrides}),
// ONE stage per status (ActionableAgile-style — a column per status the user later
// merges/reorders in the editor). Stage order is CATEGORY-FIRST: the phase backbone the
// user owns and confirms (To Do → Active → Wait → Done), then the changelog-inferred rank
// WITHIN a category (so In Progress precedes In Review — the order the coarse bucket can't
// give on its own), then detection order. A status the board MIS-FILES (a test queue parked
// under "Done") stays in its assigned bucket until the user re-categorises it — the
// suspicious-category nudge flags exactly that, and one re-categorisation fixes its order
// AND its WIP/CFD counting together. (Competitors derive the order from the user's board-
// column config, not by inference — the order is the user's to own; we seed a predictable
// default and the editor lets them arrange it.) Buckets EVERY key in the map — including any
// persisted-override key not in the current detection — so the derived projection is
// value-identical to the old direct map assignment (the load-bearing invariant; see
// deriveStatusCategoriesFromStages).
/** @template C, N @param {WorkflowCategories<C>} categoryByKey @param {readonly {id: WorkflowKey, name?: N}[]|null|undefined} detectedStatusIds @param {WorkflowRank|null} [inferredRank] @returns {WorkflowDefinition<C, NonNullable<N>|string>} */
function deriveDefaultWorkflowDefinition(categoryByKey, detectedStatusIds, inferredRank) {
  const rank = inferredRank || {};
  /** @type {Map<string, number>} */
  const detIdx = new Map();
  /** @type {Map<string, NonNullable<N>|string>} */
  const nameByKey = new Map();
  (detectedStatusIds || []).forEach((s, i) => {
    const k = String(s.id);
    if (!detIdx.has(k)) detIdx.set(k, i);
    if (!nameByKey.has(k)) nameByKey.set(k, s.name || k);
  });
  /** @type {readonly unknown[]} */
  const categories = WORKFLOW_CANON_CATEGORIES;
  /** @param {string} k */
  const catIdx = k => {
    const i = categories.indexOf(categoryByKey[k]);
    return i < 0 ? WORKFLOW_CANON_CATEGORIES.length : i;     // unknown category sorts last
  };
  // Presence checks guarantee the Map lookups below return their stored value.
  /** @param {string} k */
  const ord = k => (detIdx.has(k) ? /** @type {number} */ (detIdx.get(k)) : Infinity);
  const keys = Object.keys(categoryByKey).sort((a, b) => {
    const ca = catIdx(a), cb = catIdx(b);
    if (ca !== cb) return ca - cb;                            // 1) category phase order (user-owned)
    // hasOwnProperty, not `in`, mirrors the promotion own-key guard. A status
    // literally named 'toString'/'constructor'/etc. would otherwise read an inherited
    // Object.prototype member as its "rank" (NaN poisons the sort's tie-break).
    const ra = Object.prototype.hasOwnProperty.call(rank, a) ? rank[a] : Infinity; // 2) changelog order WITHIN the category
    const rb = Object.prototype.hasOwnProperty.call(rank, b) ? rank[b] : Infinity; //    (In Progress before In Review)
    if (ra !== rb) return ra - rb;
    return ord(a) - ord(b);                                  // 3) detection order
  });
  const stages = keys.map(k => ({
    id: `stage_${k}`,
    name: nameByKey.has(k) ? /** @type {NonNullable<N>|string} */ (nameByKey.get(k)) : k,
    category: categoryByKey[k],
    statuses: [k],
  }));
  const firstNonTodo = stages.findIndex(s => s.category !== 'todo');
  const firstDone = stages.findIndex(s => s.category === 'done');
  return {
    stages,
    // Defaults reproduce today's implicit rules (commitment = first leave of To-Do;
    // done = first Done-category stage). stages.length means no such boundary.
    commitmentStageIndex: firstNonTodo < 0 ? stages.length : firstNonTodo,
    doneStageIndex: firstDone < 0 ? stages.length : firstDone,
  };
}

// Project the ordered definition back to the flat {statusKey: category} map every
// existing consumer reads. Value-identical to {...inferred,...overrides} when seeded
// by deriveDefaultWorkflowDefinition (the projection invariant).
/** @template C @param {WorkflowProjection<C>|null|undefined} def @returns {Record<PropertyKey, C|undefined>} */
function deriveStatusCategoriesFromStages(def) {
  // Null-prototype, like the parser's idNames seed: the keys are status NAMES on the
  // name-keyed path, and a status genuinely named '__proto__' would otherwise be
  // unwritable (the inherited setter swallows the category string) AND read back as
  // Object.prototype — an OBJECT handed to effectiveStatusCategory, which expects a
  // category string. No other key's value changes.
  /** @type {Record<PropertyKey, C>} */
  const out = Object.create(null);
  // Native Reflect.set coerces unknown keys while preserving symbol identity.
  const setCategory = /** @type {(target: Record<PropertyKey, C>, key: unknown, category: C) => boolean} */ (Reflect.set);
  ((def && def.stages) || []).forEach(st => st.statuses.forEach(k => { setCategory(out, k, st.category); }));
  return out;
}

// statusKey → left-to-right stage index (null when unknown). Drives the ordered
// "Time in status" list; the editor will let the user change the order this reads.
/** @param {WorkflowProjection<unknown>|null|undefined} def @returns {(key: WorkflowKey) => number|null} */
function buildStageIndexOf(def) {
  /** @type {Map<string, number>} */
  const m = new Map();
  ((def && def.stages) || []).forEach((st, i) => st.statuses.forEach(k => m.set(String(k), i)));
  return key => { const v = m.get(String(key)); return v === undefined ? null : v; };
}

// A status's category in a category map, read from the map's own keys only. A handed map can be a
// plain object, so a status named like an Object.prototype member ('constructor') has no category.
/** @template C @param {WorkflowCategories<C>} map @param {string} status @returns {C|undefined} */
function ownStatusCategory(map, status) {
  return Object.hasOwn(map, status) ? map[status] : undefined;
}

// The row's CURRENT status category as an INTERNAL category
// ('todo'|'active'|'wait'|'done'|'abandoned'), or null when unknown. This is the
// single seam through which a user's Workflow-Status-Categories OVERRIDE reaches the
// category-string consumers (isWIP / the CFD departure pool / the statusCategory
// completion rule / the missing-data banner). Previously those read the raw Jira
// "Status Category" CSV column directly, so an override only reached the flow engine
// (Cycle/Active/Flow-Efficiency) — re-categorising "ready 4 testing" Done→Wait fixed
// cycle but NOT WIP or the CFD. The fix:
//   • Transition imports key state.statusCategoriesById by status NAME, so the row's
//     current status (row.status) resolves to its inferred-or-overridden category.
//     This EQUALS the raw-column mapping until the user overrides (inference also
//     trusts the CSV column first), so there is no behaviour change pre-override.
//   • NO-TiS snapshot imports are NAME-keyed (statusCategoriesKeyedByName), so the
//     current status (row.status, a name) IS a key in the category map and the stage
//     editor CAN be authoritative for WIP/CFD/completion. To keep "unchanged until
//     the user overrides", we honour the map only when its category DIFFERS from what
//     inference seeded (state.inferredCategoryBaseline) — pre-edit they're equal, so this
//     returns the raw Status Category column byte-for-byte (incl. blank → null). A
//     stage-editor re-categorisation re-derives statusCategoriesById in memory (no
//     re-normalize → baseline untouched), making cur !== baseline, so the edit applies.
//   • TiS snapshot imports are NUMERIC-id-keyed, so row.status (a name) isn't a key and
//     statusCategoriesKeyedByName is false — they fall back to mapping Jira's raw Status
//     Category column (byte-for-byte legacy). The editor can't reach their current-status
//     category, which renderStatusOverridePanel discloses.
//   • GITHUB PROJECT rows take the leading arm below — see the row metadata gate.
/**
 * @template [C=string|undefined]
 * @typedef {{inputFormat: 'snapshot'|'transitions', statusCategoriesById: WorkflowCategories<C>,
 *   statusCategoriesKeyedByName?: boolean, inferredCategoryBaseline?: WorkflowCategories<C>|null}} IssueCategoryConfig
 */
/**
 * @template C
 * @param {{status: string, statusCategory: WorkflowText, github?: unknown}} row
 * @param {IssueCategoryConfig<C>} workflowConfig
 * @returns {C|'todo'|'active'|'done'|null}
 */
function effectiveStatusCategoryWithConfig(row, workflowConfig) {
  // A Project card has NO Jira Status Category column: its Status is a Project option name, so
  // the name-keyed category map IS the mapping, current from the first render and not only
  // after an edit (the legacy column read would leave every GitHub row uncategorised). A card
  // with no Status has no category — nothing is inferred from the issue's open/closed state,
  // which is delivery, not a position in the workflow.
  if (isGithubRow(row)) return (row.status && ownStatusCategory(workflowConfig.statusCategoriesById, row.status)) || null;
  if (workflowConfig.inputFormat === 'transitions') {
    const ov = ownStatusCategory(workflowConfig.statusCategoriesById, row.status);
    if (ov) return ov;
  } else if (workflowConfig.statusCategoriesKeyedByName) {
    const cur = ownStatusCategory(workflowConfig.statusCategoriesById, row.status);
    if (cur && cur !== ownStatusCategory(workflowConfig.inferredCategoryBaseline || {}, row.status)) return cur;
  }
  return mapJiraStatusCategory(row.statusCategory);
}
