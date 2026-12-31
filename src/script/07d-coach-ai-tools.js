/* ════════════════════════════════════════════════════════════════════════
   FLOW COACH — LAYER 3: the engine tools the chat's model calls
   ────────────────────────────────────────────────────────────────────────
   The model decides WHAT to compute; Flowgauge's own code computes it. Every
   computing tool here is a caller: it narrows the dashboard's current selection to
   the scope the model named, hands those rows to the same resolvers and metric functions the
   charts use (getCompleted, headlineLeadFigures, headlineCycleFigures,
   headlineItemCounts, getCycleTimeSeries, buildMCPoolCounts,
   monteCarloHowMany / monteCarloWhen, agingWipItems, flaggedWipRows,
   buildVisibleScatterGroups), and shapes the answer. No formula lives in this file,
   and no tool writes to state: the dashboard the reader is looking at never moves
   because the model asked a question. showOnChart only resolves which of the keys
   a chart plots and says why it refuses the rest; the reader's own press, in the
   chat, is what opens the chart. readGuide, which only a Local session has, returns
   one of the dashboard's own guides and reads nothing of the board's items.

   SCOPE RULE: a tool starts from the dashboard's CURRENT selection (state.filtered,
   or state.filteredNoDate narrowed to the window the tool names, exactly the
   per-chart window rule) and only narrows it. Rows are always a fresh array, so a
   memo keyed on state.filtered can never mask a resolver change.

   SAMPLE FACTS, NEVER REFUSALS: a small cohort is still the
   team's history. A percentile or forecast result carries the figure AND its
   sample facts (items, days of history, the forecast card's own gate verdict and
   why), and the prompt makes the model say the caveat. The one exception mirrors
   the screen: below the forecast card's off gate the forecast tool says the
   dashboard shows no forecast at this history, so the chat never contradicts the
   card beside it. Cycle Time degrades to unavailable with the card's reason, never
   to Lead Time.

   PRIVACY BOUNDARY (docs/PRIVACY.md): every result is built field by field from
   the allowlist in AI_TOOL_RESULT_FIELDS, and every list is capped at
   AI_TOOL_LIST_CAP items. A row, an aged entry, a series entry or the raw export
   row is never returned or spread; the anti-regression test pins each tool's
   field list by hand and scans every result for the fields the disclosure does
   not name. Item text (keys, titles, issue types, statuses, assignee names,
   project keys, labels, dates, day figures, ages, the blocked flag, and one item's
   description on request) DOES leave through these tools, and the disclosure says so.
   ════════════════════════════════════════════════════════════════════════ */

/**
 * @typedef {'filterBoard'|'percentileOf'|'forecast'|'agingAndBlocked'|'searchItems'|'readItem'|'calculate'|'showOnChart'|'readGuide'} AiToolName
 * @typedef {'leadScatter'|'cycleScatter'|'aging'|'throughput'|'cfd'|'abandoned'} AiShowableChart
 * @typedef {{assignee: string, type: string, label: string, project: string, from: string, to: string}} AiToolFilter
 * @typedef {{
 *   filterBoard: {filter: AiToolFilter},
 *   percentileOf: {metric: 'lead'|'cycle', percentile: '50'|'70'|'85'|'95'|'98', filter: AiToolFilter},
 *   forecast: {kind: 'howMany'|'when', horizonDays: number, items: number, filter: AiToolFilter},
 *   agingAndBlocked: {filter: AiToolFilter},
 *   searchItems: {text: string, filter: AiToolFilter},
 *   readItem: {key: string},
 *   calculate: {op: 'add'|'subtract'|'multiply'|'divide'|'percentChange', a: number, b: number},
 *   showOnChart: {chart: AiShowableChart, keys: string[]},
 *   readGuide: {id: string},
 * }} AiToolInputs
 * @typedef {Record<string, unknown>} AiToolResult  What a handler returns: aiRunTool keeps only the AI_TOOL_RESULT_FIELDS names and serialises them.
 * @typedef {{type: string, description?: string, enum?: string[], items?: {type: string}, properties?: Record<string, AiToolSchema>, required?: string[], additionalProperties?: boolean}} AiToolSchema
 * @typedef {{name: AiToolName, description: string, strict: boolean, input_schema: AiToolSchema}} AiToolDefinition
 */

// The one filter object every tool that takes a scope shares. Empty string = not set. Dates are
// YYYY-MM-DD and bound the same anchor the charts use (completion date for delivered
// work, Created for everything else).
/** @type {AiToolSchema} */
const AI_TOOL_FILTER_SCHEMA = {
  type: 'object',
  properties: {
    assignee: { type: 'string', description: 'Assignee display name, exact, or "" for any' },
    type: { type: 'string', description: 'Issue type name, exact, or "" for any' },
    label: { type: 'string', description: 'One label the item must carry, or "" for any' },
    project: { type: 'string', description: 'Project key, or "" for any' },
    from: { type: 'string', description: 'Earliest date, YYYY-MM-DD, or "" for the dashboard\'s own window' },
    to: { type: 'string', description: 'Latest date, YYYY-MM-DD, or "" for the dashboard\'s own window' },
  },
  required: ['assignee', 'type', 'label', 'project', 'from', 'to'],
  additionalProperties: false,
};

// The charts showOnChart can name: its schema enum is these keys. `plots` says whether the
// chart draws one dot per item ('items') or only counts ('counts'). The histograms share
// their scatter's card, bugs and bugStatus have no card of their own, and the Forecast tab
// charts show the reader's own inputs, so none of them is here.
/** @type {Record<AiShowableChart, {title: string, card: string, plots: 'items'|'counts'}>} */
const AI_SHOWABLE_CHARTS = {
  leadScatter: { title: 'Lead Time', card: 'leadTimeCard', plots: 'items' },
  cycleScatter: { title: 'Cycle Time', card: 'cycleTimeCard', plots: 'items' },
  aging: { title: 'Aging Work in Progress', card: 'agingCard', plots: 'items' },
  throughput: { title: 'Throughput', card: 'throughputCard', plots: 'counts' },
  cfd: { title: 'Cumulative Flow', card: 'cfdCard', plots: 'counts' },
  abandoned: { title: 'Abandoned over time', card: 'abandonedCard', plots: 'counts' },
};

// Strict tool definitions (provider contract: every property required,
// additionalProperties false), sent to every session. The LAST tool carries the cache
// breakpoint, added by the request builder, so this list stays order-stable.
/** @type {AiToolDefinition[]} */
const AI_TOOLS = [
  {
    name: 'filterBoard',
    description: 'Count the items in a scope of the currently loaded board: matched items, delivered, in progress, and the top issue types and assignees. Use it to check a scope before asking for a figure.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { filter: AI_TOOL_FILTER_SCHEMA },
      required: ['filter'],
      additionalProperties: false,
    },
  },
  {
    name: 'percentileOf',
    description: 'A percentile of Lead Time (creation to delivery) or Cycle Time (commitment to delivery, waits included) in calendar days over delivered items in a scope, computed by the dashboard. Always state the sample facts it returns.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        metric: { type: 'string', enum: ['lead', 'cycle'] },
        percentile: { type: 'string', enum: ['50', '70', '85', '95', '98'] },
        filter: AI_TOOL_FILTER_SCHEMA,
      },
      required: ['metric', 'percentile', 'filter'],
      additionalProperties: false,
    },
  },
  {
    name: 'forecast',
    description: 'The dashboard\'s Monte Carlo forecast from the delivery history of a scope. kind "howMany": items likely delivered within horizonDays (set items to 0). kind "when": calendar days to deliver `items` more items (set horizonDays to 0). Returns ranges at 50, 70, 85 and 95 percent confidence plus the sample facts.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['howMany', 'when'] },
        horizonDays: { type: 'integer', description: 'Days ahead for howMany; 0 for when' },
        items: { type: 'integer', description: 'Items to deliver for when; 0 for howMany' },
        filter: AI_TOOL_FILTER_SCHEMA,
      },
      required: ['kind', 'horizonDays', 'items', 'filter'],
      additionalProperties: false,
    },
  },
  {
    name: 'agingAndBlocked',
    description: 'Work in progress in a scope, oldest first, with each item\'s age in calendar days since work started, the delivered-work percentiles it is compared against, and the currently blocked (flagged) items with their causes.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { filter: AI_TOOL_FILTER_SCHEMA },
      required: ['filter'],
      additionalProperties: false,
    },
  },
  {
    name: 'searchItems',
    description: 'Find items in a scope whose key, title or labels contain the text. Returns up to 20 matches.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { text: { type: 'string' }, filter: AI_TOOL_FILTER_SCHEMA },
      required: ['text', 'filter'],
      additionalProperties: false,
    },
  },
  {
    name: 'readItem',
    description: 'One item by key: its title, type, status, assignee, labels, dates, lead time, cycle time or age, blocked flag, and its description when the loaded export carries one.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
      additionalProperties: false,
    },
  },
  {
    name: 'calculate',
    description: 'Arithmetic on two figures you already received, so no figure is worked out in your head: add, subtract, multiply, divide, or percentChange from a to b.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['add', 'subtract', 'multiply', 'divide', 'percentChange'] },
        a: { type: 'number' },
        b: { type: 'number' },
      },
      required: ['op', 'a', 'b'],
      additionalProperties: false,
    },
  },
  {
    name: 'showOnChart',
    description: 'Offer the reader a Show me button that opens one of the dashboard\'s existing charts and marks the items you name. Nothing moves until the reader presses it, and it draws nothing new and carries no figures. leadScatter, cycleScatter and aging plot items: give up to 20 item keys exactly as you received them. throughput, cfd and abandoned plot counts: give an empty keys list to open the chart. The result says which keys are on the chart and why any are not.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        chart: { type: 'string', enum: Object.keys(AI_SHOWABLE_CHARTS) },
        keys: { type: 'array', items: { type: 'string' } },
      },
      required: ['chart', 'keys'],
      additionalProperties: false,
    },
  },
];

// A Local session is sent no guide pack, so it alone has this tool to look a guide up with.
/** @type {AiToolDefinition} */
const AI_GUIDE_TOOL = {
  name: 'readGuide',
  description: 'One of the dashboard\'s own plain-language guides, in full, by id. Call it before you explain a metric or a control.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: { id: { type: 'string', enum: COACH_GUIDES.map(g => g.id) } },
    required: ['id'],
    additionalProperties: false,
  },
};
const AI_LOCAL_TOOLS = [...AI_TOOLS, AI_GUIDE_TOOL];

// The tools a session is sent, and the only ones aiRunTool runs for it.
/** @param {AiSession} session */
function aiToolsFor(session) {
  return session.provider === 'local' ? AI_LOCAL_TOOLS : AI_TOOLS;
}

// The top-level keys each tool may return. aiRunTool passes every result through this
// allowlist, so a field a handler did not mean to expose cannot leave, and the
// anti-regression test scans the serialised result for the field names the
// disclosure does not name.
/** @type {Record<AiToolName, string[]>} */
const AI_TOOL_RESULT_FIELDS = {
  filterBoard: ['scope', 'matched', 'delivered', 'inProgress', 'byType', 'byTypeTruncated', 'byAssignee', 'byAssigneeTruncated'],
  percentileOf: ['scope', 'metric', 'label', 'percentile', 'days', 'sample', 'unavailable', 'why'],
  forecast: ['scope', 'kind', 'horizonDays', 'items', 'confidence', 'whatIfScale', 'splitRate', 'dashboardForecastGroup', 'sample', 'unavailable', 'why'],
  agingAndBlocked: ['scope', 'inProgress', 'reference', 'items', 'blocked'],
  searchItems: ['scope', 'text', 'total', 'items', 'truncated'],
  readItem: ['key', 'title', 'type', 'status', 'statusCategory', 'assignee', 'project', 'labels', 'created', 'resolved', 'leadTimeDays', 'cycleTimeDays', 'cycleTimeUnavailable', 'ageDays', 'ageBasis', 'blocked', 'description', 'descriptionUnavailable', 'truncated'],
  calculate: ['op', 'a', 'b', 'result'],
  showOnChart: ['chart', 'title', 'tab', 'shown', 'notShown', 'unavailable', 'why'],
  readGuide: ['id', 'title', 'summary', 'text'],
};

// The result fields that only repeat what the call named, per tool, each a path of one or two
// names. The figure check does not read them (aiToolSupplied): a value the model chose is not a
// figure Flowgauge supplied. They are still sent, so the model can quote the scope it asked for.
// A field that repeats a fixed choice (`metric`, `kind`, `op`) holds no figure and is not
// listed, and readItem's `key` is the found row's own. readGuide's `id` is listed, because a
// guide's id could hold a number. `scope.dates` is left off on purpose: a date the call named for its window is read as a name, so an answer may repeat it whole, and
// as a name its numerals ground nothing. A result field added later that repeats an input is
// added here.
const AI_TOOL_SCOPE_ECHOES = ['scope.assignee', 'scope.type', 'scope.label', 'scope.project'];
/** @type {Record<AiToolName, string[]>} */
const AI_TOOL_ECHOES = {
  filterBoard: AI_TOOL_SCOPE_ECHOES,
  percentileOf: [...AI_TOOL_SCOPE_ECHOES, 'percentile'],
  forecast: [...AI_TOOL_SCOPE_ECHOES, 'horizonDays', 'items', 'confidence.unit'],
  agingAndBlocked: AI_TOOL_SCOPE_ECHOES,
  searchItems: [...AI_TOOL_SCOPE_ECHOES, 'text'],
  readItem: [],
  calculate: ['a', 'b'],
  showOnChart: ['shown', 'notShown'],
  readGuide: ['id'],
};

// A successful result as the figure check reads it: without the fields that repeat its call.
// `result` is the caller's own parsed copy and is changed in place; what is sent is not.
/** @param {AiToolName} name @param {Record<string, unknown>} result  Parsed JSON of a tool result, read by dotted path. @returns {Record<string, unknown>} */
function aiToolSupplied(name, result) {
  for (const path of AI_TOOL_ECHOES[name]) {
    const [field, sub] = path.split('.');
    if (!sub) delete result[field];
    else if (result[field]) delete (/** @type {Record<string, unknown>} */ (result[field]))[sub];
  }
  return result;
}

const AI_TOOL_LIST_CAP = 20;
const AI_TOOL_DESCRIPTION_CAP = 4000;

// One decimal for day figures, the rounding rule the prompt states.
/** @param {number} x */
const aiRound1 = x => Math.round(x * 10) / 10;

// Minimal check of a tool_use input against the tool's strict schema: every declared
// property present with the declared type (and enum), nothing extra. The provider
// enforces the same contract, so this only has to catch a stub or a fault, and it
// returns the reason rather than throwing (the loop reports it to the model as an
// is_error result).
/** @param {AiToolSchema} schema @param {unknown} input @param {string} [path] @returns {string|null} */
function aiValidateToolInput(schema, input, path = 'input') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return `${path} must be an object`;
  const props = schema.properties || {};
  for (const key of Object.keys(input)) {
    // Own property only: `constructor` or `toString` is not a field of any tool.
    if (!Object.prototype.hasOwnProperty.call(props, key)) return `${path}.${key} is not a field of this tool`;
  }
  for (const key of schema.required || []) {
    const spec = props[key];
    const v = /** @type {Record<string, unknown>} */ (input)[key];
    if (v === undefined) return `${path}.${key} is missing`;
    if (spec.type === 'object') {
      const nested = aiValidateToolInput(spec, v, `${path}.${key}`);
      if (nested) return nested;
    } else if (spec.type === 'string') {
      if (typeof v !== 'string') return `${path}.${key} must be a string`;
      if (spec.enum && !spec.enum.includes(v)) return `${path}.${key} must be one of ${spec.enum.join(', ')}`;
    } else if (spec.type === 'array') {
      if (!Array.isArray(v) || v.some(item => typeof item !== 'string')) return `${path}.${key} must be a list of item keys`;
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(v)) return `${path}.${key} must be a whole number`;
    } else if (spec.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) return `${path}.${key} must be a number`;
    }
  }
  return null;
}

/** @type {Record<string, string>} */
const AI_CYCLE_UNAVAILABLE_WHY = {
  'no-completions': 'No delivered items in this scope, so there is no Cycle Time to read.',
  'no-todo-category': 'No workflow status is categorised as To Do, so Cycle Time cannot be separated from Lead Time; the dashboard shows Cycle Time as unavailable rather than substitute Lead Time.',
  'below-coverage': 'Too few delivered items have a computable Cycle Time, so the dashboard shows Cycle Time as unavailable rather than substitute Lead Time.',
};

// The item keys one chart plots right now, read through the seams its renderer reads (the
// per-chart window, the breakdown selection, the aging cohort), so the chart and this answer
// cannot disagree. A chart that cannot draw items says why instead: {unavailable, why}.
/** @param {AiShowableChart} chart @returns {{keys: (string|undefined)[], unavailable?: undefined, why?: undefined}|{keys?: undefined, unavailable: true, why: string}} */
function aiChartPlottedKeys(chart) {
  /** @param {{key?: string}[]} points */
  const keysOf = points => [...new Set(points.map(p => p.key))];
  /** @param {readonly MetricSample[]} series */
  const scatterKeys = series => keysOf(buildVisibleScatterGroups(series).flatMap(g => g.points));
  if (chart === 'leadScatter') return { keys: scatterKeys(getLeadTimeSeries(getChartRows('leadTime')).series) };
  if (state.githubRepository) return { unavailable: true, why: GITHUB_REPOSITORY_NO_STAGES };
  if (chart === 'cycleScatter') {
    const stats = getCycleTimeSeries({ excludeUnworked: !!state.systemLTExcludeUnworked, rows: getChartRows('cycleTime') });
    const reason = cycleUnavailableReason(stats);
    if (reason && reason !== 'no-completions') return { unavailable: true, why: AI_CYCLE_UNAVAILABLE_WHY[reason] };
    return { keys: scatterKeys(stats.series) };
  }
  return { keys: keysOf(agingWipItems(state.filtered.filter(inAgingCohort), new Date())) };
}

// Names what one agingWipItems entry's age counts from, so no tool quotes a calendar age as a Work Item Age.
/** @param {AgingItem} a */
function aiAgeBasis(a) {
  if (!a.estimated) return 'days since work started';
  const calendar = 'calendar days since created (work start unknown for this item)';
  const defect = timeInStatusDefect(a.row, 'todo');
  return defect ? timeInStatusDefectNote(calendar, defect, 'a To Do status', 'Work Item Age') : calendar;
}

/** @type {{[N in AiToolName]: (input: AiToolInputs[N]) => AiToolResult}} */
const AI_TOOL_HANDLERS = {
  filterBoard({ filter }) {
    const { rows, scope } = aiToolRows(filter);
    /** @param {'type'|'assignee'} key */
    const top = key => {
      const counts = new Map();
      rows.forEach(r => { const v = (r[key] || '').trim() || '(none)'; counts.set(v, (counts.get(v) || 0) + 1); });
      const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
      return { entries: sorted.slice(0, 10).map(([name, count]) => ({ name, count })), truncated: sorted.length > 10 };
    };
    const byType = top('type');
    const byAssignee = top('assignee');
    // Available counts come from the same headline builder as the tiles.
    const counts = headlineItemCounts(rows);
    return {
      scope,
      matched: rows.length,
      delivered: counts.delivered,
      inProgress: state.githubRepository ? { unavailable: true, why: GITHUB_REPOSITORY_NO_STAGES } : counts.inProgress,
      byType: byType.entries,
      byTypeTruncated: byType.truncated,
      byAssignee: byAssignee.entries,
      byAssigneeTruncated: byAssignee.truncated,
    };
  },

  percentileOf({ metric, percentile, filter }) {
    const { rows, scope, window } = aiToolRows(filter);
    const p = Number(percentile);
    const label = metric === 'cycle' ? 'Cycle Time (commitment to delivery, waits included)' : 'Lead Time (creation to delivery)';
    // The tiles and this tool read one ladder, so they cannot disagree on a percentile. Only
    // the metric asked for is computed.
    /** @type {number} */
    let n;
    /** @type {PercentileLadder|null} */
    let dist;
    if (metric === 'cycle') {
      if (state.githubRepository) return { scope, metric, label, percentile: p, unavailable: true, why: GITHUB_REPOSITORY_NO_STAGES };
      const figures = headlineCycleFigures({ rows, allRows: state.rows, inputFormat: state.inputFormat });
      if (figures.cycleReason) {
        return { scope, metric, label, percentile: p, unavailable: true, why: AI_CYCLE_UNAVAILABLE_WHY[figures.cycleReason] };
      }
      n = figures.cycleN;
      dist = figures.cycleDist;
    } else {
      const figures = headlineLeadFigures(rows);
      n = figures.leadN;
      dist = figures.leadDist;
    }
    const completed = getCompleted(rows);
    /** @type {ReturnType<typeof aiSampleFacts> & {delivered?: number}} */
    const sample = aiSampleFacts(completed, buildMCPoolCounts(completed, 'day', window));
    if (n === 0) return { scope, metric, label, percentile: p, unavailable: true, why: 'No delivered items in this scope, so there is no distribution to take a percentile of.', sample };
    // The percentile rests on the items with a computable value, which for Cycle Time can be
    // a minority of the delivered cohort the gate describes; both counts are stated.
    sample.delivered = sample.items;
    sample.items = n;
    if (n !== completed.length) sample.why += `; the percentile itself rests on the ${n} of them with a computable ${metric === 'cycle' ? 'Cycle Time' : 'Lead Time'}`;
    return { scope, metric, label, percentile: p, days: aiRound1(/** @type {Record<string, number>} */ (dist)['p' + p]), sample };
  },

  forecast: aiForecast,

  agingAndBlocked({ filter }) {
    const { rows, scope } = aiToolRows(filter);
    if (state.githubRepository) return { scope,
      inProgress: { items: null, pastP85: null, pastP95: null, blocked: null, unavailable: true, why: GITHUB_REPOSITORY_NO_STAGES },
      reference: { available: false, why: GITHUB_REPOSITORY_NO_STAGES }, items: [], blocked: [] };
    const now = new Date();
    const wip = rows.filter(inAgingCohort);
    const aged = agingWipItems(wip, now);
    const bands = agingReferenceBands(rows);
    const blockedKeys = new Set(flaggedWipRows(rows).map(r => r.key));
    /** @param {AgingItem} a */
    const item = a => ({
      key: a.key,
      title: a.row.summary || '',
      type: a.row.type || '',
      status: a.status || '',
      assignee: a.row.assignee || '(unassigned)',
      labels: (a.row.labels || []).slice(),
      ageDays: aiRound1(a.age),
      ageBasis: aiAgeBasis(a),
      blocked: blockedKeys.has(a.key),
    });
    /** @param {AgingItem} a */
    const cause = a => blockedCauseLabels(a.row).length
      ? { causes: blockedCauseLabels(a.row).slice(), causeSource: 'the item\'s labels' }
      : { causes: [a.status || ''], causeSource: 'the status it is stuck in (no label names a cause)' };
    const blocked = aged.filter(a => blockedKeys.has(a.key));
    const pastP85 = bands.p85 != null ? aged.filter(a => a.age >= bands.p85).length : null;
    const pastP95 = bands.p95 != null ? aged.filter(a => a.age >= bands.p95).length : null;
    return {
      scope,
      inProgress: { items: aged.length, pastP85, pastP95, blocked: blocked.length, basis: 'started and unfinished work, including started items parked in To Do-category stages where status history records the start' },
      reference: bands.unavailableReason
        ? { available: false, why: AI_CYCLE_UNAVAILABLE_WHY[bands.unavailableReason] }
        : { available: true, basis: 'delivered Cycle Time', p50: aiRound1(bands.p50), p85: aiRound1(bands.p85), p95: aiRound1(bands.p95) },
      items: /** @type {{key: string}[]} */ (aged.slice(0, AI_TOOL_LIST_CAP).map(item)).concat(aged.length > AI_TOOL_LIST_CAP ? [{ key: `(${aged.length - AI_TOOL_LIST_CAP} younger items not listed)` }] : []),
      blocked: blocked.slice(0, AI_TOOL_LIST_CAP).map(a => ({ ...item(a), ...cause(a) })),
    };
  },

  searchItems({ text, filter }) {
    const { rows, scope } = aiToolRows(filter);
    const q = text.trim().toLowerCase();
    const hits = q ? rows.filter(r =>
      String(r.key || '').toLowerCase().includes(q) ||
      String(r.summary || '').toLowerCase().includes(q) ||
      (r.labels || []).some(l => String(l).toLowerCase().includes(q))) : [];
    const now = new Date();
    /** @param {NormalizedIssue} r */
    const age = r => {
      const a = agingWipItems([r], now)[0];
      return { ageDays: aiRound1(a.age), ageBasis: aiAgeBasis(a) };
    };
    return {
      scope,
      text,
      total: hits.length,
      truncated: hits.length > AI_TOOL_LIST_CAP,
      items: hits.slice(0, AI_TOOL_LIST_CAP).map(r => ({
        key: r.key, title: r.summary || '', type: r.type || '', status: state.githubRepository ? GITHUB_REPOSITORY_NO_STAGES : r.status || '',
        assignee: r.assignee || '(unassigned)',
        ...(isCompleted(r) && r.leadTime != null ? { leadTimeDays: aiRound1(r.leadTime) } : {}),
        ...(state.githubRepository ? { ageDays: null, ageBasis: GITHUB_REPOSITORY_NO_STAGES } : inAgingCohort(r) ? age(r) : {}),
      })),
    };
  },

  readItem({ key }) {
    const r = state.filteredNoDate.find(x => aiEq(x.key, key));
    if (!r) throw new Error(`no item with key ${key} in the dashboard's current filters`);
    /** @type {{key: string, title: string, type: string, status: string, statusCategory: unknown, assignee: string, project: string, labels: string[], created: string|null, resolved: string|null, blocked: boolean, leadTimeDays?: number, cycleTimeDays?: number|null, cycleTimeUnavailable?: string, ageDays?: number|null, ageBasis?: string, description?: string, descriptionUnavailable?: string, truncated?: boolean}} */
    const out = {
      key: r.key,
      title: r.summary || '',
      type: r.type || '',
      status: r.status || '',
      statusCategory: effectiveStatusCategory(r),
      assignee: r.assignee || '(unassigned)',
      project: r.project || '',
      labels: (r.labels || []).slice(),
      created: aiLocalDate(r.created),
      resolved: aiLocalDate(getCompletionDate(r)),
      blocked: flaggedWipRows([r]).length > 0,
    };
    if (state.githubRepository) {
      Object.assign(out, { status: GITHUB_REPOSITORY_NO_STAGES, statusCategory: null, cycleTimeDays: null,
        cycleTimeUnavailable: GITHUB_REPOSITORY_NO_STAGES, ageDays: null, ageBasis: GITHUB_REPOSITORY_NO_STAGES });
      if (isCompleted(r) && r.leadTime != null) out.leadTimeDays = aiRound1(r.leadTime);
    } else if (isCompleted(r)) {
      if (r.leadTime != null) out.leadTimeDays = aiRound1(r.leadTime);
      // Read through the series: it holds the no-To-Do gate that the per-item getCycleTime lacks.
      const cs = getCycleTimeSeries({ rows: [r] });
      if (cycleUnavailableReason(cs) === 'no-todo-category') out.cycleTimeUnavailable = AI_CYCLE_UNAVAILABLE_WHY['no-todo-category'];
      else if (cs.series.length) out.cycleTimeDays = aiRound1(cs.series[0].value);
    } else if (inAgingCohort(r)) {
      const a = agingWipItems([r], new Date())[0];
      out.ageDays = aiRound1(a.age);
      out.ageBasis = aiAgeBasis(a);
    }
    // Every normalised row keeps its source row in _raw; a CSV export carries a Description
    // column (possibly blank), while the live pull's reshaped rows carry no such column at all.
    const raw = r._raw && typeof r._raw.Description === 'string' ? r._raw.Description : null;
    if (raw == null) out.descriptionUnavailable = 'not carried by this data source: the live pull does not fetch descriptions in this version';
    else if (!raw.trim()) out.descriptionUnavailable = 'the export carries no description for this item';
    else {
      out.description = raw.slice(0, AI_TOOL_DESCRIPTION_CAP);
      out.truncated = raw.length > AI_TOOL_DESCRIPTION_CAP;
    }
    return out;
  },

  calculate({ op, a, b }) {
    /** @type {number} */
    let result;
    if (op === 'add') result = a + b;
    else if (op === 'subtract') result = a - b;
    else if (op === 'multiply') result = a * b;
    else if (op === 'divide') { if (b === 0) throw new Error('cannot divide by zero'); result = a / b; }
    else { if (a === 0) throw new Error('percentChange from zero is undefined'); result = ((b - a) / Math.abs(a)) * 100; }
    return { op, a, b, result: Math.round(result * 100) / 100 };
  },

  // Resolves only: which of the named keys the chart plots, and why it refuses the rest.
  // Nothing moves here; the reader's press does (07c).
  showOnChart({ chart, keys }) {
    const { title, plots } = AI_SHOWABLE_CHARTS[chart];
    if (plots === 'counts' && keys.length) throw new Error(`${title} plots counts, not items: call showOnChart with an empty keys list to open it`);
    if (keys.length > AI_TOOL_LIST_CAP) throw new Error(`keys holds at most ${AI_TOOL_LIST_CAP} item keys`);
    const tab = /** @type {HTMLElement} */ (document.querySelector(`.tab-strip button[data-tab="${CHART_TAB[chart]}"]`)).textContent.trim();
    /** @type {{chart: AiShowableChart, title: string, tab: string, shown: string[], notShown: {key: string, why: string}[], unavailable?: boolean, why?: string}} */
    const opened = { chart, title, tab, shown: [], notShown: [] };
    if (plots === 'counts') return opened;
    const plotted = aiChartPlottedKeys(chart);
    if (plotted.unavailable) return { ...opened, unavailable: true, why: plotted.why };
    /** @type {string[]} */
    const asked = [];
    for (const wanted of keys) {
      if (asked.some(k => aiEq(k, wanted))) continue;
      asked.push(wanted);
      const onChart = plotted.keys.find(k => aiEq(k, wanted));
      if (onChart !== undefined) { opened.shown.push(onChart); continue; }
      const inView = state.filteredNoDate.find(r => aiEq(r.key, wanted));
      opened.notShown.push(inView
        ? { key: inView.key, why: 'in the current filters, but not plotted on this chart in the current view' }
        : { key: wanted, why: "no item with this key in the dashboard's current filters" });
    }
    return opened;
  },

  readGuide({ id }) {
    const guide = /** @type {CoachGuide} */ (COACH_GUIDES.find(g => g.id === id));   // the schema's enum is these ids
    return { id, title: guide.title, summary: guide.summary, text: aiGuideText(guide) };
  },
};

// Run one tool_use against the loaded state, from the tools `session` has. Returns the
// provider's tool_result content (a JSON string) and whether it is an error. Never throws: an unknown
// tool, a malformed input or an uncomputable answer is reported to the model as
// data, with the reason, per the no-silent-fallback rule.
/** @param {string} name @param {unknown} input @param {AiSession} [session] @returns {{content: string, isError: boolean}} */
function aiRunTool(name, input, session = aiPanel.session) {
  const tool = aiToolsFor(session).find(t => t.name === name);
  if (!tool) return { content: JSON.stringify({ error: `no tool named ${name}` }), isError: true };
  const invalid = aiValidateToolInput(tool.input_schema, input);
  if (invalid) return { content: JSON.stringify({ error: invalid }), isError: true };
  if (!state.rows.length) return { content: JSON.stringify({ error: 'no board is loaded' }), isError: true };
  try {
    // The input passed aiValidateToolInput against this tool's own schema just above.
    const result = /** @type {(input: unknown) => AiToolResult} */ (AI_TOOL_HANDLERS[/** @type {AiToolName} */ (name)])(input);
    /** @type {Record<string, unknown>} */
    const allowed = {};
    for (const key of AI_TOOL_RESULT_FIELDS[/** @type {AiToolName} */ (name)]) if (result[key] !== undefined) allowed[key] = result[key];
    return { content: JSON.stringify(allowed), isError: false };
  } catch (err) {
    return { content: JSON.stringify({ error: (err && /** @type {Error} */ (err).message) || String(err) }), isError: true };
  }
}
