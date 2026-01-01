// The usage engine the Usage view ran in the page before it asked Rust: price every Turn, group a selection and answer
// what the Rust `usage_extent` and `usage_summary` commands answer, from a usage file's text. It is a copy for tests:
// the browser stub (tests/_helpers.ts installUsageStub) answers both commands from it, in the browser's own time zone,
// and the parity corpus (scripts/lib/usage-summary-parity.test.mjs) keeps its sources equal to Rust's answers.
//
// Everything is built inside usageReferenceEngine() so that none of it names a page global: the page keeps the price
// catalogue (USAGE_PRICE_CATALOGUE, USAGE_CODEX_ALIASES) and the date, repository and statistics helpers the
// engine reads by name when the function is called. `summary(query, text)` decodes the work items a query carries (their
// cohort, references and parent groups) instead of working them out from loaded items, as Rust does. `wire` and `page`
// cut a summary answer to what the page receives from `usage_summary` and `usage_page`. The engine's own pieces it
// returns beside these are the ones the pricing, aggregation and join tests call directly; its USAGE_FILTER_ALL is its
// own Symbol, which only its functions read.
function usageReferenceEngine() {
  // The types of the engine's own rows, prices and selections, which the page no longer holds.
  /**
   * @typedef {string|symbol|null} UsageEngineFilter A category pick: the engine's own USAGE_FILTER_ALL, a name or
   *   Unattributed (null).
   * @typedef {Exclude<UsageEngineFilter, null>} UsageEngineRuntimeFilter
   * @typedef {{schema: number, displayName: string|null}} UsageHeader
   * @typedef {{kind: 'usage-file-corrupt'}|{kind: 'usage-file-schema', schema: number}} UsageFileFailure
   * @typedef {{corrupt: true, reason: UsageFileFailure}|{corrupt: false, header: UsageHeader,
   *   rows: UsageRow[], allowanceReadings?: UsageAllowanceReading[]}} UsageParsed
   * @typedef {{input: bigint, cacheRead: bigint, cacheWrite: bigint, output: bigint}} UsageExactClasses Billionths of a dollar.
   * @typedef {{cost: number, byClass: UsageCostClasses, exact: UsageExactClasses|null, unreportedCache: boolean,
   *   outputUnrecorded?: true, longContext?: boolean, chargesUnlogged?: true, unpriced?: never}} UsagePriced
   * @typedef {{unpriced: UsageUnpricedReason, cost?: never, byClass?: never, exact?: never, unreportedCache?: never,
   *   outputUnrecorded?: never, longContext?: never, chargesUnlogged?: never}} UsageUnpriced
   * @typedef {{nanodollars: bigint, approximate: number|null}} UsageCostSum
   * @typedef {UsagePriced|UsageUnpriced} UsagePrice
   * @typedef {{input: number, output: number|null, cacheRead: number|null, cacheWrite5m: number|null,
   *   cacheWrite1h: number|null, cacheWriteUnclassified: number|null, cacheWrite: number|null,
   *   thinking: number|null, outputUnchecked: boolean, outputRecovered: boolean}} UsageRecordedTokens
   * @typedef {{row: UsageRow, recorded: UsageRecordedTokens, price: UsagePrice}} UsageTurnFact
   * @typedef {{total: bigint|null, byRepository: Map<string|null, bigint>}} UsageComparisonCost
   * @typedef {{rows: readonly UsageRow[], prices: UsagePrices, zone: string, time: Float64Array, day: Float64Array,
   *   first: number, last: number, turns: (UsageTurnFact|undefined)[],
   *   calendar: ({week: number, month: number, weekday: number, hour: number}|undefined)[]}} UsageRowFacts
   * @typedef {{key: string, summary: string, parentMissing: boolean, loadedChildren: number|null,
   *   matchedChildren: number|null, tally: UsageTally|null}} UsageParentRecord
   * @typedef {{byId: Map<string, {tally: UsageTally, indices: number[]}>, facts: UsageRowFacts}} UsageSessionSelection
   * @typedef {{sessionId: string, tally: UsageTally, runtimes: Set<string>, repositories: Set<string|null>, first: number, workItems: string[]}} UsageSession
   * @typedef {{day: number, tally: UsageTally, first: number, last: number}} UsageSessionDay
   * @typedef {{tally: UsageTally, byModel: Map<string, UsageTally>, days: UsageSessionDay[], byWorkItem: Map<string|null, UsageTally>,
   *   turns: UsageSessionTurn[]}} UsageSessionDetail
   */
  const USAGE_PRICES = USAGE_PRICE_CATALOGUE.prices;
  const USAGE_ANTIGRAVITY_MODELS = USAGE_PRICE_CATALOGUE.antigravityModels;
  const USAGE_OPENAI_LONG_CONTEXT = USAGE_PRICE_CATALOGUE.openaiLongContext;
  const USAGE_CLAUDE_LONG_CONTEXT = USAGE_PRICE_CATALOGUE.claudeLongContext;

const USAGE_LINE_MAX_BYTES = 1024 * 1024;
const USAGE_FILE_SCHEMA = 2;
const USAGE_ALLOWANCE_MAX_RESET_SECONDS = 253402300799; // End of UTC year 9999.
const USAGE_ALLOWANCE_TIMESTAMP = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
/** @type {readonly UsageUnpricedReason[]} */
const USAGE_UNPRICED_REASONS = ['unknown-model', 'before-first-epoch', 'before-first-mapping', 'cache-write-ttl-unknown', 'unknown-runtime', 'long-context-unknown'];
// The pick that keeps every Turn for a category filter. Not a string, since repository and branch are file
// text and may be any string, and not null, which is the Unattributed filter.
const USAGE_FILTER_ALL = Symbol('usage filter: all');
// About five years: a longer range shows no day-by-day breakdowns rather than build one tally a day.
const USAGE_MAX_DAYS = 1830;
// Rows without a recorded decision use the exact job branch, then the job worktree folder. An Antigravity row has
// only its branch: its reader gives a job branch to a `.claude/worktrees/job-<N>` folder alone.
const USAGE_JOB_BRANCH = /^job\/([1-9]\d{0,8})$/;
const USAGE_JOB_FOLDERS = [/(?:^|\/)job-([1-9]\d{0,8})$/, /\/jobs\/([1-9]\d{0,8})$/];
const USAGE_ISSUE_NUMBER = /^[1-9]\d{0,8}$/;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function usageIsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A count above 2^53 cannot be held exactly, so it is refused rather than rounded.
/** @param {unknown} value @returns {value is number} */
function usageIsCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} value @returns {value is UsageStartType} */
function usageIsStartType(value) {
  return value === 'desktop-app' || value === 'launcher' || value === 'terminal' || value === 'unattributed';
}

// Match the ledger grammar in usage/repositories.rs before either transport supplies a decision.
/** @param {unknown} value @returns {value is string} */
function usageIsCodexWorkItem(value) {
  if (typeof value !== 'string') return false;
  if (value === 'unattributed' || /^jira:[A-Z][A-Z0-9]+-[1-9][0-9]*(?![\s\S])/.test(value)) return true;
  const match = /^([a-z0-9.-]+)\/[a-z0-9][a-z0-9_-]*\/([a-z0-9._-]+)#[1-9][0-9]{0,8}(?![\s\S])/.exec(value);
  if (!match) return false;
  const [, host, repo] = match;
  return repo !== '.' && repo !== '..' && host.length <= 253 && host.includes('.')
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

/** @param {string} line @returns {unknown} */
function usageParseLine(line) {
  // UTF-8 spends at most 3 bytes per UTF-16 unit, so only a line past a third of the cap is encoded.
  if (line.length > USAGE_LINE_MAX_BYTES / 3 && new TextEncoder().encode(line).length > USAGE_LINE_MAX_BYTES) return undefined;
  try { return JSON.parse(line); } catch (e) { return undefined; }
}

// The row as Rust's UsageRow reads it, rebuilt from the named keys only, or null when Rust would
// refuse it; a timestamp that does not parse is refused here too, since every figure is dated. A
// blank repository, branch or agent type is read as null, so it groups as Unattributed and never
// shows as a blank filter option or row.
/** @param {unknown} value @returns {UsageRow|null} */
function usageReadRow(value) {
  if (!usageIsObject(value) || value.kind !== 'turn') return null;
  const { thread, repositoryRule, runtime, turnId, sessionId, timestamp, model, workingDirectory,
    inputTokens, outputTokens } = value;
  if (thread !== 'main' && thread !== 'subagent') return null;
  if (repositoryRule !== 'remote' && repositoryRule !== 'heuristic' && repositoryRule !== 'unattributed') return null;
  if (typeof runtime !== 'string' || typeof turnId !== 'string' || typeof sessionId !== 'string'
    || typeof timestamp !== 'string' || typeof model !== 'string' || typeof workingDirectory !== 'string') return null;
  if (!usageIsCount(inputTokens) || !usageIsCount(outputTokens)) return null;
  const cacheReadTokens = value.cacheReadTokens ?? null;
  const cacheWrite5mTokens = value.cacheWrite5mTokens ?? null;
  const cacheWrite1hTokens = value.cacheWrite1hTokens ?? null;
  const cacheWriteTokens = value.cacheWriteTokens ?? null;
  const thinkingTokens = value.thinkingTokens ?? null;
  if ((cacheReadTokens !== null && !usageIsCount(cacheReadTokens))
    || (cacheWrite5mTokens !== null && !usageIsCount(cacheWrite5mTokens))
    || (cacheWrite1hTokens !== null && !usageIsCount(cacheWrite1hTokens))
    || (cacheWriteTokens !== null && !usageIsCount(cacheWriteTokens))
    || (thinkingTokens !== null && !usageIsCount(thinkingTokens))) return null;
  const agentType = value.agentType ?? null;
  const branch = value.branch ?? null;
  const repository = value.repository ?? null;
  if ((agentType !== null && typeof agentType !== 'string')
    || (branch !== null && typeof branch !== 'string')
    || (repository !== null && typeof repository !== 'string')) return null;
  const startType = value.startType ?? 'unattributed';
  if (!usageIsStartType(startType)) return null;
  let codexWorkItem;
  if ('codexWorkItem' in value) {
    if (runtime !== 'codex' || !usageIsCodexWorkItem(value.codexWorkItem)) return null;
    codexWorkItem = value.codexWorkItem;
  }
  const outputRecorded = value.outputRecorded ?? null;
  const outputSource = value.outputSource ?? null;
  /** @type {UsageRowFields} */
  const row = {
    kind: 'turn', thread, repositoryRule, runtime, turnId, sessionId, timestamp, model, workingDirectory, startType,
    inputTokens, outputTokens, cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens, cacheWriteTokens, thinkingTokens,
    agentType: agentType === null || agentType.trim() === '' ? null : agentType,
    branch: branch === null || branch.trim() === '' ? null : branch,
    repository: repository === null || repository.trim() === '' ? null : repository,
    ...(codexWorkItem === undefined ? {} : { codexWorkItem }),
  };
  if (Number.isNaN(Date.parse(timestamp))) return null;
  // Where a Turn's output count came from; null on a row written before output counts were checked.
  // Only the pairs the writer produces (output_flags_admissible in usage/store.rs); any other contradicts itself.
  if (outputRecorded === null && outputSource === null) return { ...row, outputRecorded, outputSource };
  if (outputRecorded === true && outputSource === 'transcript') return { ...row, outputRecorded, outputSource };
  if (runtime === 'claude-code' && outputRecorded === true && outputSource === 'telemetry') return { ...row, runtime, outputRecorded, outputSource };
  if (runtime === 'claude-code' && outputRecorded === false && outputSource === 'transcript') return { ...row, runtime, outputRecorded, outputSource };
  return null;
}

/** @param {UsageFileFailure} [reason] @returns {{corrupt: true, reason: UsageFileFailure}} */
function usageCorrupt(reason = { kind: 'usage-file-corrupt' }) {
  return { corrupt: true, reason };
}

/** @param {unknown} schema @returns {schema is number} */
function usageIsSchema(schema) {
  return usageIsCount(schema) && schema <= 0xFFFFFFFF;
}

// The store with parse_store's strictness (usage/store.rs): a missing or unreadable header, a newer schema,
// any unreadable or duplicate record refuses the whole file, because Rust refuses
// it on the next regenerate too. It refuses every input Rust refuses that JSON.parse can
// distinguish; JSON.parse hides three: a count written 1.0, a key repeated in one line (the last
// wins) and a header written as a JSON array.
// Returns the header, Turns and (schema 2) allowance readings, or a corrupt result where
// reason has the {kind, ...} shape of the failures the usage commands send (src-tauri/src/usage/failure.rs),
// built here from the file text.
/** @param {string} text @returns {UsageParsed} */
function parseUsageJsonl(text) {
  const lines = text.split('\n').filter((line) => line !== '');
  const header = lines.length ? usageParseLine(lines[0]) : undefined;
  if (!usageIsObject(header) || typeof header.kind !== 'string' || 'codexWorkItem' in header) return usageCorrupt();
  if (!usageIsSchema(header.schema)) return usageCorrupt();
  if (header.schema > USAGE_FILE_SCHEMA) return usageCorrupt({ kind: 'usage-file-schema', schema: header.schema });
  if (header.kind !== 'header') return usageCorrupt();
  /** @type {UsageRow[]} */
  const rows = [];
  const keys = new Set();
  /** @type {UsageAllowanceReading[]|undefined} */
  const allowanceReadings = header.schema === USAGE_FILE_SCHEMA ? [] : undefined;
  const allowanceKeys = new Set();
  for (const line of lines.slice(1)) {
    const value = usageParseLine(line);
    if (allowanceReadings && usageIsObject(value) && value.kind === 'weeklyAllowance') {
      if (!usageAdmitAllowance(value, allowanceReadings, allowanceKeys)) return usageCorrupt();
    } else if (!usageAdmitRow(value, rows, keys)) return usageCorrupt();
  }
  const displayName = typeof header.displayName === 'string' ? header.displayName : null;
  return { corrupt: false, header: { schema: header.schema, displayName }, rows,
    ...(allowanceReadings ? { allowanceReadings } : {}) };
}

// Adds the row `value` reads as to `rows`, or answers false when it is unreadable or its (runtime, turnId)
// is already in `keys`; both readers refuse a file on the first false.
/** @param {unknown} value @param {UsageRow[]} rows @param {Set<string>} keys @returns {boolean} */
function usageAdmitRow(value, rows, keys) {
  const row = usageReadRow(value);
  if (!row) return false;
  const key = JSON.stringify([row.runtime, row.turnId]);
  if (keys.has(key)) return false;
  keys.add(key);
  rows.push(row);
  return true;
}

/** @param {string} timestamp */
function usageIsAllowanceTimestamp(timestamp) {
  if (!USAGE_ALLOWANCE_TIMESTAMP.test(timestamp)) return false;
  // Date.parse overflows some out-of-range days into the next month. Check the calendar day itself.
  const day = timestamp.slice(0, 10);
  return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
}

/** @param {unknown} value @param {UsageAllowanceReading[]} readings @param {Set<string>} keys */
function usageAdmitAllowance(value, readings, keys) {
  if (!usageIsObject(value) || 'codexWorkItem' in value) return false;
  const { kind, runtime, timestamp, usedPercent, resetsAtSeconds } = value;
  if (kind !== 'weeklyAllowance' || runtime !== 'codex'
    || typeof timestamp !== 'string' || !usageIsAllowanceTimestamp(timestamp)
    || typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)
    || usedPercent < 0 || usedPercent > Number.MAX_SAFE_INTEGER
    || (resetsAtSeconds !== null && (!usageIsCount(resetsAtSeconds)
      || resetsAtSeconds === 0 || resetsAtSeconds > USAGE_ALLOWANCE_MAX_RESET_SECONDS))) return false;
  const percent = usedPercent + 0;
  const key = JSON.stringify([runtime, timestamp, percent, resetsAtSeconds]);
  if (keys.has(key)) return false;
  keys.add(key);
  readings.push({ kind, runtime, timestamp, usedPercent: percent, resetsAtSeconds });
  return true;
}

// Local midnight of a calendar date; monthIndex and day may overflow as in new Date(). setFullYear,
// since new Date(year, monthIndex, day) reads a year below 100 as 19xx.
/** @param {number} year @param {number} monthIndex @param {number} day */
function usageLocalDay(year, monthIndex, day) {
  const date = new Date(0);
  date.setFullYear(year, monthIndex, day);
  date.setHours(0, 0, 0, 0);
  return date;
}

// YYYY-MM-DD with a four-digit year, the form a date input and the price rows' effectiveFrom use.
/** @param {Date} date */
function usageLocalDate(date) {
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// The last of the dated rows in force on the Turn's local calendar date, or undefined before the first.
/** @template {{effectiveFrom: string}} T @param {readonly T[]} rows @param {Date} turnDate @returns {T|undefined} */
function usageRowOn(rows, turnDate) {
  const day = usageLocalDate(turnDate);
  return rows.filter((row) => row.effectiveFrom <= day).pop();
}

// The price row in force on the Turn's local calendar date: an exact model id, else the id with one
// trailing -YYYYMMDD removed, and nothing looser, so a new id stays unpriced until it has a row.
// Returns { epoch } or { unpriced: reason }.
/** @template {{effectiveFrom: string}} T @param {string} modelId @param {Date} turnDate @param {Record<string, T[]>} prices @returns {{epoch: T, unpriced?: never}|{unpriced: UsageUnpricedReason, epoch?: never}} */
function priceEpochFor(modelId, turnDate, prices) {
  /** @param {string} id */
  const has = (id) => Object.prototype.hasOwnProperty.call(prices, id);
  const alias = modelId.replace(/-\d{8}$/, '');
  const id = has(modelId) ? modelId : has(alias) ? alias : null;
  if (id === null) return { unpriced: 'unknown-model' };
  const epoch = usageRowOn(prices[id], turnDate);
  return epoch ? { epoch } : { unpriced: 'before-first-epoch' };
}

// Thousandths of dollars per million tokens are billionths of dollars per token.
// A billed rate outside that scale has no exact amount.
/** @param {[count: number|null, baseRate: number, factor: number][]} classes */
function usageExactCost(classes) {
  let total = 0n;
  for (const [count, baseRate, factor] of classes) {
    if (!count) continue;
    const base = Math.round(baseRate * 1000);
    const doubledFactor = factor * 2;
    if (!Number.isSafeInteger(base) || base / 1000 !== baseRate || !Number.isSafeInteger(doubledFactor)) return null;
    const doubledRate = BigInt(base) * BigInt(doubledFactor);
    if (doubledRate % 2n !== 0n) return null;
    total += BigInt(count) * (doubledRate / 2n);
  }
  return total;
}

// Each class's exact amount, or null when any class has a rate outside the exact scale.
/** @param {...[count: number|null, baseRate: number, factor: number][]} classes input, cache read, cache write, output @returns {UsageExactClasses|null} */
function usageExactClasses(...classes) {
  const amounts = classes.map(usageExactCost);
  if (amounts.includes(null)) return null;
  const [input, cacheRead, cacheWrite, output] = /** @type {bigint[]} */ (amounts);
  return { input, cacheRead, cacheWrite, output };
}

/** @param {UsageExactClasses} exact */
function usageExactTotal(exact) {
  return exact.input + exact.cacheRead + exact.cacheWrite + exact.output;
}

/** @param {UsageRow} row @returns {UsageRecordedTokens} */
function usageRecordedTokens(row) {
  // A Turn with unrecorded output still holds a placeholder count.
  const output = row.outputRecorded === false ? null : row.outputTokens;
  const { cacheWrite5mTokens: cacheWrite5m, cacheWrite1hTokens: cacheWrite1h, cacheWriteTokens: cacheWriteUnclassified } = row;
  return {
    input: row.inputTokens,
    output,
    cacheRead: row.cacheReadTokens,
    cacheWrite5m,
    cacheWrite1h,
    cacheWriteUnclassified,
    cacheWrite: cacheWrite5m === null && cacheWrite1h === null && cacheWriteUnclassified === null
      ? null : (cacheWrite5m ?? 0) + (cacheWrite1h ?? 0) + (cacheWriteUnclassified ?? 0),
    // Thinking is part of output, so an unrecorded output's thinking count is unrecorded too.
    thinking: output === null ? null : row.thinkingTokens,
    // Codex output is always recorded, so only a Claude Code row read before the check is in doubt.
    outputUnchecked: row.outputRecorded === null && row.runtime === 'claude-code',
    outputRecovered: row.outputSource === 'telemetry',
  };
}

// A Codex alias resolves to the model OpenAI said served it on the Turn's date, then prices as that
// model. Codex does not charge for cache writes, so their count is tokens only; cache read is the one
// cache class it charges, so only its absence leaves the cost short, unless on a long-context model it
// also leaves the rate tier unknown. longContext says whether USAGE_OPENAI_LONG_CONTEXT's rates were applied.
/** @param {UsageRow} row @param {Record<string, UsagePriceEpoch[]>} prices @param {UsageRecordedTokens} recorded @returns {UsagePrice} */
function priceCodexTurn(row, prices, recorded) {
  const turnDate = new Date(row.timestamp);
  const mappings = Object.prototype.hasOwnProperty.call(USAGE_CODEX_ALIASES, row.model) ? USAGE_CODEX_ALIASES[row.model] : null;
  const mapping = mappings && usageRowOn(mappings, turnDate);
  if (mappings && !mapping) return { unpriced: 'before-first-mapping' };
  const { epoch, unpriced } = priceEpochFor(mapping ? mapping.model : row.model, turnDate, prices);
  if (unpriced) return { unpriced };
  if (epoch.longContext && recorded.cacheRead === null && recorded.input <= USAGE_OPENAI_LONG_CONTEXT.above) {
    return { unpriced: 'long-context-unknown' };
  }
  const longContext = epoch.longContext && recorded.input + (recorded.cacheRead ?? 0) > USAGE_OPENAI_LONG_CONTEXT.above;
  const inputFactor = longContext ? USAGE_OPENAI_LONG_CONTEXT.inputRates : 1;
  const outputFactor = longContext ? USAGE_OPENAI_LONG_CONTEXT.output : 1;
  const price = usagePriced({
    input: recorded.input * epoch.input * inputFactor / 1e6,
    cacheRead: (recorded.cacheRead ?? 0) * epoch.cacheRead * inputFactor / 1e6,
    cacheWrite: 0,
    output: (recorded.output ?? 0) * epoch.output * outputFactor / 1e6,
  }, usageExactClasses(
    [[recorded.input, epoch.input, inputFactor]],
    [[recorded.cacheRead, epoch.cacheRead, inputFactor]],
    [],
    [[recorded.output ?? 0, epoch.output, outputFactor]],
  ), recorded.cacheRead === null, recorded.output === null);
  return { ...price, longContext };
}

// Missing output has no charge; outputUnrecorded marks the cost as a lower bound.
/** @param {UsageCostClasses} byClass @param {UsageExactClasses|null} exact @param {boolean} unreportedCache @param {boolean} outputUnrecorded @returns {UsagePriced} */
function usagePriced(byClass, exact, unreportedCache, outputUnrecorded) {
  const cost = byClass.input + byClass.cacheRead + byClass.cacheWrite + byClass.output;
  if (outputUnrecorded) {
    return { cost, byClass, exact, unreportedCache, outputUnrecorded: true };
  }
  return { cost, byClass, exact, unreportedCache };
}

// An Antigravity id prices as the base model USAGE_ANTIGRAVITY_MODELS maps it to: a Claude base at Anthropic's
// rates, a Gemini base at Google's. Antigravity does not log the output's thinking share, Flash's cache storage or a
// Claude model's cache writes, so a priced Turn is always a lower bound: chargesUnlogged says so. Gemini implicit
// caching has no write charge; a missing cache read or output count marks a Gemini Turn's cost incomplete.
/** @param {UsageRow} row @param {UsagePrices} prices @param {UsageRecordedTokens} recorded @returns {UsagePrice} */
function priceAntigravityTurn(row, prices, recorded) {
  if (!Object.prototype.hasOwnProperty.call(USAGE_ANTIGRAVITY_MODELS, row.model)) return { unpriced: 'unknown-model' };
  const base = USAGE_ANTIGRAVITY_MODELS[row.model];
  if (base.startsWith('claude-')) {
    const claude = priceClaudeTurn(row, base, prices['claude-code'], recorded);
    return claude.unpriced ? claude : { ...claude, chargesUnlogged: true };
  }
  const { epoch, unpriced } = priceEpochFor(base, new Date(row.timestamp), prices.antigravity);
  if (unpriced) return { unpriced };
  const price = usagePriced({
    input: recorded.input * epoch.input / 1e6,
    cacheRead: (recorded.cacheRead ?? 0) * epoch.cacheRead / 1e6,
    cacheWrite: 0,
    output: (recorded.output ?? 0) * epoch.output / 1e6,
  }, usageExactClasses(
    [[recorded.input, epoch.input, 1]],
    [[recorded.cacheRead, epoch.cacheRead, 1]],
    [],
    [[recorded.output ?? 0, epoch.output, 1]],
  ), recorded.cacheRead === null, recorded.output === null);
  return { ...price, chargesUnlogged: true };
}

// USD at list price from `prices`, USAGE_PRICES keyed by runtime. Thinking is part of output and
// never added. A null count of a charged cache class was not reported: it adds nothing here and
// unreportedCache says so. A TTL-less cache write with no TTL split cannot be priced without
// guessing its rate. A priced Turn carries each class's exact amount, or null for an unsupported rate.
/** @param {UsageRow} row @param {UsagePrices} prices @param {UsageRecordedTokens} [recorded] @returns {UsagePrice} */
function priceTurn(row, prices, recorded = usageRecordedTokens(row)) {
  if (row.runtime === 'codex') return priceCodexTurn(row, prices.codex, recorded);
  if (row.runtime === 'antigravity') return priceAntigravityTurn(row, prices, recorded);
  if (row.runtime !== 'claude-code') return { unpriced: 'unknown-runtime' };
  return priceClaudeTurn(row, row.model, prices['claude-code'], recorded);
}

// The Claude price table's rule for one model id, Claude Code's own and an Antigravity Claude model's alike.
/** @param {UsageRow} row @param {string} model @param {Record<string, UsageClaudePriceEpoch[]>} table @param {UsageRecordedTokens} recorded @returns {UsagePrice} */
function priceClaudeTurn(row, model, table, recorded) {
  const { epoch, unpriced } = priceEpochFor(model, new Date(row.timestamp), table);
  if (unpriced) return { unpriced };
  if (recorded.cacheWriteUnclassified !== null && recorded.cacheWrite5m === null && recorded.cacheWrite1h === null) {
    return { unpriced: 'cache-write-ttl-unknown' };
  }
  // A positive unclassified write is additional to the TTL fields, not a duplicate total.
  if (epoch.longContext && (recorded.cacheWriteUnclassified ?? 0) > 0) return { unpriced: 'cache-write-ttl-unknown' };
  const unreportedCache = recorded.cacheRead === null || recorded.cacheWrite5m === null || recorded.cacheWrite1h === null;
  const knownPrompt = recorded.input + (recorded.cacheRead ?? 0) + (recorded.cacheWrite5m ?? 0) + (recorded.cacheWrite1h ?? 0);
  const longContextAbove = epoch.longContextAbove ?? USAGE_CLAUDE_LONG_CONTEXT.above;
  if (epoch.longContext && unreportedCache && knownPrompt <= longContextAbove) return { unpriced: 'long-context-unknown' };
  const longContext = epoch.longContext && knownPrompt > longContextAbove;
  const inputFactor = longContext ? (epoch.longContextInputFactor ?? USAGE_CLAUDE_LONG_CONTEXT.inputFactor) : 1;
  const outputFactor = longContext ? (epoch.longContextOutputFactor ?? USAGE_CLAUDE_LONG_CONTEXT.outputFactor) : 1;
  return usagePriced({
    input: recorded.input * epoch.input * inputFactor / 1e6,
    cacheRead: (recorded.cacheRead ?? 0) * epoch.cacheRead * inputFactor / 1e6,
    cacheWrite: ((recorded.cacheWrite5m ?? 0) * epoch.cacheWrite5m + (recorded.cacheWrite1h ?? 0) * epoch.cacheWrite1h) * inputFactor / 1e6,
    output: (recorded.output ?? 0) * epoch.output * outputFactor / 1e6,
  }, usageExactClasses(
    [[recorded.input, epoch.input, inputFactor]],
    [[recorded.cacheRead, epoch.cacheRead, inputFactor]],
    [[recorded.cacheWrite5m, epoch.cacheWrite5m, inputFactor], [recorded.cacheWrite1h, epoch.cacheWrite1h, inputFactor]],
    [[recorded.output ?? 0, epoch.output, outputFactor]],
  ), unreportedCache, recorded.output === null);
}

/** @returns {string} */
function usageTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

// Row facts are held per rows array, price table and time zone, parallel to `rows` by index.
// The first pass fills `time`, `day` (local midnight) and `first`/`last`. The `turns` and
// `calendar` entries are filled on first use. Nothing here holds today, so midnight cannot make
// a held fact stale.
/** @param {readonly UsageRow[]} rows @param {UsagePrices} prices @returns {UsageRowFacts} */
function usageRowFacts(rows, prices) {
  const time = new Float64Array(rows.length);
  const day = new Float64Array(rows.length);
  let first = Infinity;
  let last = -Infinity;
  for (let i = 0; i < rows.length; i++) {
    const at = Date.parse(rows[i].timestamp);
    time[i] = at;
    day[i] = startOfDay(at).getTime();
    first = Math.min(first, at);
    last = Math.max(last, at);
  }
  return { rows, prices, zone: usageTimeZone(), time, day, first, last, turns: new Array(rows.length), calendar: new Array(rows.length) };
}

/** @param {UsageRowFacts} facts @param {number} i @returns {UsageTurnFact} */
function usageFactTurn(facts, i) {
  const held = facts.turns[i];
  if (held) return held;
  const row = facts.rows[i];
  const recorded = usageRecordedTokens(row);
  const price = priceTurn(row, facts.prices, recorded);
  return (facts.turns[i] = { row, recorded, price });
}

// Turn `i`'s local Monday-start week and calendar month midnights (ms), getDay() and getHours().
/** @param {UsageRowFacts} facts @param {number} i */
function usageFactCalendar(facts, i) {
  const held = facts.calendar[i];
  if (held) return held;
  const at = new Date(facts.time[i]);
  return (facts.calendar[i] = { week: startOfWeek(at).getTime(), month: usageLocalDay(at.getFullYear(), at.getMonth(), 1).getTime(), weekday: at.getDay(), hour: at.getHours() });
}

// Local calendar days, today inclusive: 7d, 9d and 30d walk back N-1 days; 'between' is from..to, both
// local-midnight Dates. 'all' answers null bounds, which aggregateUsage resolves to the first and last
// usage day.
/** @param {UsageRange['preset']} preset @param {Date|null} from @param {Date} today @param {Date|null} [to] @returns {UsageBounds} */
function usageRangeBounds(preset, from, today, to = null) {
  const end = startOfDay(today);
  /** @param {number} days */
  const back = (days) => new Date(end.getFullYear(), end.getMonth(), end.getDate() - days);
  if (preset === '7d') return { start: back(6), end };
  if (preset === '9d') return { start: back(8), end };
  if (preset === '30d') return { start: back(29), end };
  if (preset === 'from') {
    // The active From control is seeded before render and refuses cleared dates.
    return { start: startOfDay(/** @type {Date} */ (from)), end };
  }
  if (preset === 'between') {
    // Custom comparison controls are seeded together and refuse cleared dates.
    return { start: startOfDay(/** @type {Date} */ (from)), end: startOfDay(/** @type {Date} */ (to)) };
  }
  return { start: null, end: null };
}

// The dayCount local calendar days ending the day before `start`, as a 'between' range: the period
// before a range of that length. Stepped on dates, so a DST change between them cannot shift a bound.
/** @param {Date} start @param {number} dayCount @returns {UsagePreviousRange} */
function usagePreviousRange(start, dayCount) {
  /** @param {number} offset */
  const day = (offset) => usageLocalDay(start.getFullYear(), start.getMonth(), start.getDate() + offset);
  return { preset: 'between', from: day(-dayCount), to: day(-1) };
}

/**
 * @typedef {{kind: 'unpriced-now'}|{kind: 'unpriced-before'}|{kind: 'none-before'}|
 *   {kind: 'change', direction: 'up'|'down'|'same', phrase: string}} UsageFigureChange
 * @typedef {{preset: 'between', from: Date, to: Date}} UsagePreviousRange
 * @typedef {{kind: 'all'}|{kind: 'unrecorded'|'partial', previous: UsagePreviousRange, firstDay: Date}|
 *   {kind: 'recorded', previous: UsagePreviousRange}} UsageChangeBasis
 */

// A top figure's change on the previous period's figure. A null figure is one every Turn of which is unpriced.
// A previous figure of zero or unpriced has no ratio: dividing by it would invent a percent, so it is its own kind.
/** @param {number|null} current @param {number|null} previous @returns {UsageFigureChange} */
function usageFigureChange(current, previous) {
  if (current === null) return { kind: 'unpriced-now' };
  if (previous === null) return { kind: 'unpriced-before' };
  if (previous === 0) return { kind: 'none-before' };
  const ratio = (current - previous) / previous;
  const direction = ratio > 0 ? 'up' : ratio < 0 ? 'down' : 'same';
  const percent = Math.round(Math.abs(ratio) * 100);
  const word = direction === 'up' ? 'Up' : 'Down';
  const phrase = direction === 'same' ? 'Same' : `${word} ${percent === 0 ? 'less than 1' : percent.toLocaleString()}%`;
  return { kind: 'change', direction, phrase };
}

// What the previous period holds on record: `first` is the earliest Turn in ms. All time has no previous period.
/** @param {UsageRange['preset']} preset @param {Date} start @param {number} dayCount @param {number} first @returns {UsageChangeBasis} */
function usageChangeBasis(preset, start, dayCount, first) {
  if (preset === 'all') return { kind: 'all' };
  const previous = usagePreviousRange(start, dayCount);
  const firstDay = startOfDay(new Date(first));
  if (previous.to.getTime() < firstDay.getTime()) return { kind: 'unrecorded', previous, firstDay };
  if (previous.from.getTime() < firstDay.getTime()) return { kind: 'partial', previous, firstDay };
  return { kind: 'recorded', previous };
}

// A sum of priced Turns' dollars: whole billionths of a dollar while each Turn has an exact amount, with any Turn
// that has none added as its dollars apart. Read in dollars, converted once from the whole sum.
/** @returns {UsageCostSum} */
function usageCostSum() {
  return { nanodollars: 0n, approximate: null };
}

/** @param {UsageCostSum} sum @param {bigint|null} exact @param {number} dollars */
function usageAddCost(sum, exact, dollars) {
  if (exact === null) sum.approximate = (sum.approximate ?? 0) + dollars;
  else sum.nanodollars += exact;
}

/** @param {UsageCostSum} sum */
function usageDollars(sum) {
  // The decimal value of the nanodollars, converted once so it is correctly rounded: Number() then a division by 1e9
  // would round twice above 2^53 nanodollars.
  const exact = Number(`${sum.nanodollars / 1_000_000_000n}.${String(sum.nanodollars % 1_000_000_000n).padStart(9, "0")}`);
  return sum.approximate === null ? exact : exact + sum.approximate;
}

// The cost sums behind each tally's and tool total's dollar fields, which are written from them after each add.
/** @type {WeakMap<object, any>} */
const usageCostSums = new WeakMap();

/** @template T @param {object} owner @param {() => T} sums @returns {T} */
function usageCostSumsOf(owner, sums) {
  if (!usageCostSums.has(owner)) usageCostSums.set(owner, sums());
  return usageCostSums.get(owner);
}

/** @returns {UsageTally} */
function usageTally() {
  return {
    turns: 0,
    cost: 0,
    costByClass: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    tokens: { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite: 0, output: 0, thinking: 0 },
    thinkingReported: 0,
    unreportedCache: 0,
    chargesUnlogged: 0,
    longContext: 0,
    cacheWriteUnreported: 0,
    codexCacheWriteUnreported: 0,
    antigravityCacheWriteUnreported: 0,
    outputUnrecorded: 0,
    outputRecovered: 0,
    outputUnchecked: 0,
    unpriced: { count: 0, reasons: { 'unknown-model': 0, 'before-first-epoch': 0, 'before-first-mapping': 0, 'cache-write-ttl-unknown': 0, 'unknown-runtime': 0, 'long-context-unknown': 0 } },
    sessions: new Set(),
    workingDirectories: new Set(),
  };
}

/** @template K @param {Map<K, UsageTally>} map @param {K} key @param {UsageTurnFact} turn */
function usageAddToGroup(map, key, turn) {
  if (!map.has(key)) map.set(key, usageTally());
  // The missing group was inserted immediately above.
  usageAddTurn(/** @type {UsageTally} */ (map.get(key)), turn);
}

/** @param {UsageTally} tally @param {UsageTurnFact} turn */
function usageAddTurn(tally, { row, recorded, price }) {
  const tokens = tally.tokens;
  tally.turns += 1;
  tally.sessions.add(row.sessionId);
  tally.workingDirectories.add(row.workingDirectory);
  tokens.input += recorded.input;
  if (recorded.output === null) tally.outputUnrecorded += 1;
  else tokens.output += recorded.output;
  if (recorded.outputRecovered) tally.outputRecovered += 1;
  if (recorded.outputUnchecked) tally.outputUnchecked += 1;
  tokens.cacheRead += recorded.cacheRead ?? 0;
  tokens.cacheWrite5m += recorded.cacheWrite5m ?? 0;
  tokens.cacheWrite1h += recorded.cacheWrite1h ?? 0;
  tokens.cacheWrite += recorded.cacheWriteUnclassified ?? 0;
  // Codex logs report no cache write; the tally counts wholly missing write observations for disclosure.
  if (recorded.cacheWrite === null) {
    tally.cacheWriteUnreported += 1;
    if (row.runtime === 'codex') tally.codexCacheWriteUnreported += 1;
    if (row.runtime === 'antigravity') tally.antigravityCacheWriteUnreported += 1;
  }
  if (recorded.thinking !== null) {
    tokens.thinking += recorded.thinking;
    tally.thinkingReported += 1;
  }
  if (price.unpriced) {
    tally.unpriced.count += 1;
    tally.unpriced.reasons[price.unpriced] += 1;
    return;
  }
  const { exact } = price;
  const sums = usageCostSumsOf(tally, () => ({
    cost: usageCostSum(), byClass: { input: usageCostSum(), cacheRead: usageCostSum(), cacheWrite: usageCostSum(), output: usageCostSum() },
  }));
  usageAddCost(sums.cost, exact && usageExactTotal(exact), price.cost);
  tally.cost = usageDollars(sums.cost);
  for (const cls of /** @type {const} */ (['input', 'cacheRead', 'cacheWrite', 'output'])) {
    usageAddCost(sums.byClass[cls], exact && exact[cls], price.byClass[cls]);
    tally.costByClass[cls] = usageDollars(sums.byClass[cls]);
  }
  if (price.unreportedCache) tally.unreportedCache += 1;
  if (price.chargesUnlogged) tally.chargesUnlogged += 1;
  if (price.longContext) tally.longContext += 1;
}

// The local calendar days from start to end inclusive, counted on their dates so a DST or offset
// change between them cannot shift the count. setUTCFullYear, since Date.UTC reads a year below 100
// as 19xx.
/** @param {Date} start @param {Date} end */
function usageDayCount(start, end) {
  /** @param {Date} date */
  const utcDay = (date) => new Date(0).setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate()) / 864e5;
  return utcDay(end) - utcDay(start) + 1;
}

// Every calendar day from start to end inclusive; a day without Turns is an empty tally.
/** @param {Map<number, UsageTally>} byDay @param {Date} start @param {Date} end */
function usageDailyBuckets(byDay, start, end) {
  const days = [];
  for (let day = start; day <= end; day = usageLocalDay(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
    days.push({ day, tally: byDay.get(day.getTime()) || usageTally() });
  }
  return days;
}

/**
 * @typedef {'day'|'week'|'month'} UsageCostGranularity
 * @typedef {{start: Date, from: Date, to: Date, partial: boolean, tally: UsageTally}} UsagePeriod
 */

// Every day, Monday-start week or calendar month the range touches, oldest first, each with its tally (empty
// when it has no Turns), its first and last day inside the range, and whether it is only partly inside it. It walks
// `days`, so a clock change cannot shift it; `usage` holds the week and month tallies.
/** @param {Pick<UsageAggregate, 'byWeek'|'byMonth'>} usage @param {NonNullable<UsageAggregate['days']>} days @param {UsageCostGranularity} granularity @returns {UsagePeriod[]} */
function usageCostPeriods(usage, days, granularity) {
  if (granularity === 'day') return days.map(({ day, tally }) => ({ start: day, from: day, to: day, partial: false, tally }));
  const byPeriod = granularity === 'week' ? usage.byWeek : usage.byMonth;
  /** @param {Date} day */
  const periodStart = (day) => (granularity === 'week' ? startOfWeek(day) : usageLocalDay(day.getFullYear(), day.getMonth(), 1));
  /** @param {Date} start */
  const periodLength = (start) => (granularity === 'week' ? 7 : usageLocalDay(start.getFullYear(), start.getMonth() + 1, 0).getDate());
  /** @type {Map<number, {start: Date, from: Date, to: Date, covered: number}>} */
  const spans = new Map();
  for (const { day } of days) {
    const start = periodStart(day);
    const span = spans.get(start.getTime());
    if (span) {
      span.to = day;
      span.covered += 1;
    } else {
      spans.set(start.getTime(), { start, from: day, to: day, covered: 1 });
    }
  }
  return [...spans].map(([key, { start, from, to, covered }]) => ({ start, from, to, partial: covered < periodLength(start), tally: byPeriod.get(key) ?? usageTally() }));
}

// Whether a Turn passes the runtime, repository and branch filters aggregateUsage applies; `repo`
// and `branch` are a name, null for Unattributed, or USAGE_FILTER_ALL, and `runtime` is a runtime
// name or USAGE_FILTER_ALL.
/** @param {UsageRow} row @param {UsageEngineRuntimeFilter} runtime @param {UsageEngineFilter} repo @param {UsageEngineFilter} branch */
function usageRowPasses(row, runtime, repo, branch) {
  if (runtime !== USAGE_FILTER_ALL && row.runtime !== runtime) return false;
  if (repo !== USAGE_FILTER_ALL && row.repository !== repo) return false;
  if (branch !== USAGE_FILTER_ALL && row.branch !== branch) return false;
  return true;
}

// Whether a local midnight (ms) is a day of the range; no bounds (an empty usage file) hold no day.
/** @param {number} day @param {UsageBounds} bounds */
function usageDayInBounds(day, { start, end }) {
  if (start === null) return false;
  return day >= start.getTime() && day <= end.getTime();
}

// Each observation belongs to its local day. Resets come from every saved reading on that day,
// including those below the peak. Missing days stay empty, and All time follows the readings.
/** @typedef {{day: Date, peak: number|null, resets: number[]}} UsageAllowanceDay */
/** @param {readonly UsageAllowanceReading[]} readings @param {UsageRange} range @param {Date} today
 * @returns {UsageBounds & {dayCount: number, days: UsageAllowanceDay[]|null}} */
function usageAllowanceDays(readings, range, today) {
  const bounds = usageRangeBounds(range.preset, range.from, today, range.to);
  const all = range.preset === 'all';
  /** @type {Map<number, {peak: number, resets: Set<number>}>} */
  const observed = new Map();
  let first = Infinity;
  let last = -Infinity;
  for (const { timestamp, usedPercent, resetsAtSeconds } of readings) {
    const day = startOfDay(Date.parse(timestamp)).getTime();
    if (all) {
      first = Math.min(first, day);
      last = Math.max(last, day);
    } else if (!usageDayInBounds(day, bounds)) continue;
    const entry = observed.get(day) ?? { peak: usedPercent, resets: new Set() };
    entry.peak = Math.max(entry.peak, usedPercent);
    if (resetsAtSeconds !== null) entry.resets.add(resetsAtSeconds);
    observed.set(day, entry);
  }
  const selectedBounds = first === Infinity ? bounds : { start: new Date(first), end: new Date(last) };
  const { start, end } = selectedBounds;
  const dayCount = start === null ? 0 : usageDayCount(start, end);
  /** @type {UsageAllowanceDay[]|null} */
  const days = dayCount > USAGE_MAX_DAYS ? null : [];
  if (days && observed.size && start !== null) {
    for (let day = start; day <= end; day = usageLocalDay(day.getFullYear(), day.getMonth(), day.getDate() + 1)) {
      const entry = observed.get(day.getTime());
      days.push({ day, peak: entry?.peak ?? null, resets: entry ? [...entry.resets].sort((a, b) => a - b) : [] });
    }
  }
  return { ...selectedBounds, dayCount, days };
}

// The branches the picked range, Tool and repository hold usage for, sorted; the branch filter lists these.
/** @param {readonly UsageRow[]} rows @param {UsageBounds} bounds @param {UsageEngineFilter} repo @param {UsageEngineRuntimeFilter} runtime @param {UsageRowFacts} facts @returns {string[]} */
function usageBranchesInSelection(rows, bounds, repo, runtime, facts) {
  const branches = new Set();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.branch !== null && usageRowPasses(row, runtime, repo, USAGE_FILTER_ALL) && usageDayInBounds(facts.day[i], bounds)) branches.add(row.branch);
  }
  return [...branches].sort();
}

/**
 * @typedef {{byId: Map<string, {tally: UsageTally, indices: number[]}>, facts: UsageRowFacts}} UsageSessionSelection
 * @typedef {{sessionId: string, tally: UsageTally, runtimes: Set<string>, repositories: Set<string|null>, first: number, workItems: string[]}} UsageSession
 * @typedef {{day: number, tally: UsageTally, first: number, last: number}} UsageSessionDay
 * @typedef {{identity: string, time: number, model: string, outputUnchecked: boolean,
 *   counts: {input: number, cacheRead: number|null, cacheWrite: number|null, output: number|null}}} UsageSessionTurn
 * @typedef {{tally: UsageTally, byModel: Map<string, UsageTally>, days: UsageSessionDay[], byWorkItem: Map<string|null, UsageTally>,
 *   turns: UsageSessionTurn[]}} UsageSessionDetail
 */

/**
 * @typedef {Pick<UsageTally, 'turns'|'unreportedCache'|'chargesUnlogged'|'outputUnrecorded'> & {unpriced: {count: number}}} UsageCostSummary
 */

/** @typedef {'output'|'cache'|'unlogged'|'unpriced'} UsageLowerBoundReason */

// What leaves an amount short of the full figure. A priced-Turn mean divides its unpriced Turns out,
// so they alone never make it a lower bound.
/** @param {UsageCostSummary} tally @param {boolean} [pricedMean] @returns {UsageLowerBoundReason[]} */
function usageLowerBoundReasons(tally, pricedMean = false) {
  /** @type {UsageLowerBoundReason[]} */
  const reasons = [];
  if (tally.outputUnrecorded) reasons.push('output');
  if (tally.unreportedCache) reasons.push('cache');
  if (tally.chargesUnlogged) reasons.push('unlogged');
  if (!pricedMean && tally.unpriced.count) reasons.push('unpriced');
  return reasons;
}

// Whether a group has Turns and none of them has a price.
/** @param {Pick<UsageCostSummary, 'turns'|'unpriced'>} tally */
function usageAllUnpriced(tally) {
  return tally.turns !== 0 && tally.unpriced.count === tally.turns;
}

// Every session with a Turn in the selection, costliest first, with the distinct work items its Turns name in the order
// their first Turn arrived. A session whose every Turn is unpriced comes after every session with a priced one, since
// Unpriced is not zero; ties break by tokens processed, then the first Turn (ms), then the session id in code-unit order.
/** @param {UsageSessionSelection} selection @returns {UsageSession[]} */
function usageRankSessions(selection) {
  const { facts } = selection;
  return [...selection.byId].map(([sessionId, { tally, indices }]) => {
    /** @type {Set<string>} */
    const runtimes = new Set();
    /** @type {Set<string|null>} */
    const repositories = new Set();
    /** @type {Set<string>} */
    const workItems = new Set();
    let first = Infinity;
    for (const i of indices) {
      const row = facts.rows[i];
      runtimes.add(row.runtime);
      repositories.add(row.repository);
      first = Math.min(first, facts.time[i]);
      const workItem = usageNamedWorkItemRef(row);
      if (workItem !== null) workItems.add(workItem);
    }
    return { sessionId, tally, runtimes, repositories, first, workItems: [...workItems] };
  }).sort((a, b) => Number(usageAllUnpriced(a.tally)) - Number(usageAllUnpriced(b.tally))
    || b.tally.cost - a.tally.cost
    || usageTokensProcessed(b.tally.tokens) - usageTokensProcessed(a.tally.tokens)
    || a.first - b.first
    || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
}

// One session's chronological Turns in the selection and their model, local day and work-item breakdowns.
// A Turn naming no work item goes under the null key.
/** @param {UsageSessionSelection} selection @param {string} sessionId @returns {UsageSessionDetail|null} */
function usageSessionDetail(selection, sessionId) {
  const entry = selection.byId.get(sessionId);
  if (!entry) return null;
  const { facts } = selection;
  /** @type {Map<string, UsageTally>} */
  const byModel = new Map();
  /** @type {Map<string|null, UsageTally>} */
  const byWorkItem = new Map();
  /** @type {Map<number, UsageSessionDay>} */
  const byDay = new Map();
  /** @type {UsageSessionTurn[]} */
  const turns = [];
  for (const i of entry.indices) {
    const turn = usageFactTurn(facts, i);
    const { row, recorded: { input, cacheRead, cacheWrite, output, outputUnchecked } } = turn;
    const time = facts.time[i];
    turns.push({
      identity: JSON.stringify([row.runtime, row.turnId]),
      time,
      model: row.model,
      outputUnchecked,
      counts: { input, cacheRead, cacheWrite, output },
    });
    usageAddToGroup(byModel, row.model, turn);
    usageAddToGroup(byWorkItem, usageNamedWorkItemRef(row), turn);
    const day = byDay.get(facts.day[i]);
    if (day) {
      usageAddTurn(day.tally, turn);
      day.first = Math.min(day.first, time);
      day.last = Math.max(day.last, time);
    } else {
      const tally = usageTally();
      usageAddTurn(tally, turn);
      byDay.set(facts.day[i], { day: facts.day[i], tally, first: time, last: time });
    }
  }
  turns.sort((a, b) => a.time - b.time);
  return { tally: entry.tally, byModel, days: [...byDay.values()].sort((a, b) => a.day - b.day), byWorkItem, turns };
}

// The cache hit ratio's prompt for a tally's tokens object: input plus every cache read and write.
/** @param {Pick<UsageTokenClasses, 'input'|'cacheRead'|'cacheWrite5m'|'cacheWrite1h'>} tokens */
function usagePromptTokens(tokens) {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h;
}

// Tokens processed for a tally's tokens object: the House definition is the prompt plus the cache
// write and output tokens.
/** @param {UsageTokenClasses} tokens */
function usageTokensProcessed(tokens) {
  return usagePromptTokens(tokens) + tokens.cacheWrite + tokens.output;
}

// Turn figures for one selection. `dayCount` is the range's calendar days; `days` holds
// each of them, or is null past USAGE_MAX_DAYS. Groupings are Maps, since a branch or agent type is
// file text and may be "__proto__"; a null key is the Unattributed bucket. Day, week and month keys
// are local midnight in ms. byThread is keyed 'main' and 'subagent'; byAgentType holds subagent
// Turns only, so its null key is a subagent whose type was not recorded. byWeekdayHour counts
// Turns by local getDay() then getHours(). 'all' spans the first to the last usage day of `rows`,
// whatever the runtime, repository and branch filters. `repo` and `branch` are a name, null for
// Unattributed, or USAGE_FILTER_ALL; `runtime` is a runtime name or USAGE_FILTER_ALL. `prices` is
// USAGE_PRICES in production. `facts` is usageRowFacts(rows, prices); a caller that holds it across
// calls passes it so later selections reuse each Turn's date, recorded counts and price. `captureComparisonCost`
// adds the exact comparison cost, summed from each priced Turn's exact amount.
/** @param {readonly UsageRow[]} rows @param {UsageRange} range @param {UsageEngineFilter} repo @param {UsageEngineFilter} branch @param {UsagePrices} prices @param {Date} today @param {UsageEngineRuntimeFilter} [runtime] @param {UsageRowFacts} [facts] @param {boolean} [captureComparisonCost] */
function aggregateUsage(rows, range, repo, branch, prices, today, runtime = USAGE_FILTER_ALL, facts = usageRowFacts(rows, prices), captureComparisonCost = false) {
  let bounds = usageRangeBounds(range.preset, range.from, today, range.to);
  if (range.preset === 'all' && rows.length) bounds = { start: startOfDay(facts.first), end: startOfDay(facts.last) };
  const { start, end } = bounds;
  const total = usageTally();
  /** @type {Map<string, {pricedTurns: number, totalCost: number, namedCost: number}>} */
  const byToolWorkItemCost = new Map();
  /** @type {UsageComparisonCost|undefined} */
  const comparisonCost = captureComparisonCost ? { total: 0n, byRepository: new Map() } : undefined;
  /** @type {{byDay: Map<number, UsageTally>, byWeek: Map<number, UsageTally>, byMonth: Map<number, UsageTally>, byModel: Map<string, UsageTally>, byRepository: Map<string|null, UsageTally>, byThread: Map<'main'|'subagent', UsageTally>, byAgentType: Map<string|null, UsageTally>, byStartType: Map<UsageStartType, UsageTally>}} */
  const groups = { byDay: new Map(), byWeek: new Map(), byMonth: new Map(), byModel: new Map(), byRepository: new Map(), byThread: new Map(), byAgentType: new Map(), byStartType: new Map() };
  /** @type {UsageSessionSelection} */
  const sessionSelection = { byId: new Map(), facts };
  /** @type {number[][]} */
  const byWeekdayHour = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!usageRowPasses(row, runtime, repo, branch)) continue;
    const day = facts.day[i];
    if (start === null || day < start.getTime() || day > end.getTime()) continue;
    const turn = usageFactTurn(facts, i);
    const { price } = turn;
    if (comparisonCost && !price.unpriced) {
      const amount = price.exact && usageExactTotal(price.exact);
      if (amount === null) comparisonCost.total = null;
      else {
        if (comparisonCost.total !== null) comparisonCost.total += amount;
        comparisonCost.byRepository.set(row.repository, (comparisonCost.byRepository.get(row.repository) ?? 0n) + amount);
      }
    }
    const { week, month, weekday, hour } = usageFactCalendar(facts, i);
    usageAddTurn(total, turn);
    let toolCost = byToolWorkItemCost.get(row.runtime);
    if (!toolCost) {
      toolCost = { pricedTurns: 0, totalCost: 0, namedCost: 0 };
      byToolWorkItemCost.set(row.runtime, toolCost);
    }
    if (!price.unpriced) {
      const sums = usageCostSumsOf(toolCost, () => ({ totalCost: usageCostSum(), namedCost: usageCostSum() }));
      const amount = price.exact && usageExactTotal(price.exact);
      toolCost.pricedTurns += 1;
      usageAddCost(sums.totalCost, amount, price.cost);
      toolCost.totalCost = usageDollars(sums.totalCost);
      if (usageNamedWorkItemRef(row) !== null) {
        usageAddCost(sums.namedCost, amount, price.cost);
        toolCost.namedCost = usageDollars(sums.namedCost);
      }
    }
    usageAddToGroup(groups.byDay, day, turn);
    usageAddToGroup(groups.byWeek, week, turn);
    usageAddToGroup(groups.byMonth, month, turn);
    usageAddToGroup(groups.byModel, row.model, turn);
    usageAddToGroup(groups.byRepository, row.repository, turn);
    usageAddToGroup(groups.byThread, row.thread, turn);
    if (row.thread === 'subagent') usageAddToGroup(groups.byAgentType, row.agentType, turn);
    let session = sessionSelection.byId.get(row.sessionId);
    if (!session) {
      session = { tally: usageTally(), indices: [] };
      sessionSelection.byId.set(row.sessionId, session);
    }
    usageAddTurn(session.tally, turn);
    session.indices.push(i);
    usageAddToGroup(groups.byStartType, row.startType, turn);
    byWeekdayHour[weekday][hour] += 1;
  }
  const { byDay, ...byKey } = groups;
  const dayCount = start === null ? 0 : usageDayCount(start, end);
  const days = dayCount > USAGE_MAX_DAYS ? null : start === null ? [] : usageDailyBuckets(byDay, start, end);
  const tokens = total.tokens;
  // House definitions: the cache hit ratio is the share of prompt tokens served from cache.
  const prompt = usagePromptTokens(tokens);
  return {
    ...bounds, total, dayCount, days, ...byKey, sessionSelection, byWeekdayHour, byToolWorkItemCost,
    ...(comparisonCost && { comparisonCost }),
    tokensProcessed: usageTokensProcessed(tokens),
    cacheHitRatio: prompt ? tokens.cacheRead / prompt : null,
    averageCostPerDay: dayCount ? total.cost / dayCount : null,
  };
}

// Only the canonical remote form corresponds to a GitHub repository. Local paths and aliases
// cannot establish identity, even when their last segment happens to match a repository name.
/** @param {unknown} repository */
function usageGithubRepository(repository) {
  if (typeof repository !== 'string' || !repository.startsWith('github.com/')) return null;
  const name = repository.slice('github.com/'.length);
  return githubRepositoryNameValid(name) ? name : null;
}

// Validate the complete native DTO before any metadata can supply attribution or a link.
/** @param {unknown} read @param {UsageRepositoryChoice} selected @returns {read is UsagePullRequestRead} */
function usagePullRequestReadValid(read, selected) {
  /** @type {Record<string, unknown>} */
  const value = Object(read);
  if (!githubHasExactKeys(read, ['repository', 'defaultBranch', 'readAt', 'pullRequests'])
    || !githubHasExactKeys(value.repository, ['id', 'installationId', 'nameWithOwner', 'isPrivate', 'isArchived', 'hasIssues'])
    || !githubRepositoryChoiceValid(value.repository) || !githubIsInstant(value.readAt)
    || value.repository.id !== selected.id || value.repository.nameWithOwner !== selected.nameWithOwner
    || value.repository.installationId !== selected.installationId
    || (value.defaultBranch !== null && (typeof value.defaultBranch !== 'string' || !value.defaultBranch.length))
    || !Array.isArray(value.pullRequests)) return false;
  const ids = new Set();
  const numbers = new Set();
  for (const rawPr of value.pullRequests) {
    /** @type {Record<string, unknown>} */
    const pr = Object(rawPr);
    if (!githubHasExactKeys(rawPr, ['id', 'number', 'title', 'state', 'isDraft', 'createdAt', 'closedAt', 'mergedAt', 'headRefName', 'headRepository'])
      || !githubRepositoryNodeIdValid(pr.id) || ids.has(pr.id)
      || typeof pr.number !== 'number' || !Number.isSafeInteger(pr.number) || pr.number <= 0 || numbers.has(pr.number)
      || typeof pr.title !== 'string' || typeof pr.isDraft !== 'boolean'
      || !githubIsInstant(pr.createdAt) || typeof pr.headRefName !== 'string' || !pr.headRefName.length
      || (pr.closedAt !== null && !githubIsInstant(pr.closedAt))
      || (pr.mergedAt !== null && !githubIsInstant(pr.mergedAt))) return false;
    const created = Date.parse(pr.createdAt);
    const coherent = pr.state === 'OPEN' ? pr.closedAt === null && pr.mergedAt === null
      : pr.state === 'CLOSED' ? pr.closedAt !== null && Date.parse(pr.closedAt) >= created && pr.mergedAt === null
        : pr.state === 'MERGED' && pr.closedAt !== null && pr.mergedAt !== null
          && Date.parse(pr.mergedAt) >= created && Date.parse(pr.closedAt) >= Date.parse(pr.mergedAt);
    /** @type {Record<string, unknown>} */
    const headRepository = Object(pr.headRepository);
    if (!coherent || (pr.headRepository !== null && (!githubHasExactKeys(pr.headRepository, ['id', 'nameWithOwner'])
      || !githubRepositoryNodeIdValid(headRepository.id) || !githubRepositoryNameValid(headRepository.nameWithOwner)))) return false;
    ids.add(pr.id);
    numbers.add(pr.number);
  }
  return true;
}

// The list the native side saved is shown only for the repository the page asked about, and only
// when it passes the same checks as a fresh read.
/** @param {unknown} read @param {string} name @returns {read is UsagePullRequestRead} */
function usageSavedPullRequestReadValid(read, name) {
  /** @type {Record<string, unknown>} */
  const value = Object(read);
  const repository = value.repository;
  return githubRepositoryChoiceValid(repository) && repository.nameWithOwner.toLowerCase() === name.toLowerCase()
    && usagePullRequestReadValid(read, repository);
}

// The native answer is the saved list with the login it was saved under, which the offline note names.
/** @param {unknown} answer @param {string} name @returns {answer is {login: string, read: UsagePullRequestRead}} */
function usageSavedPullRequestsValid(answer, name) {
  /** @type {Record<string, unknown>} */
  const value = Object(answer);
  return githubHasExactKeys(answer, ['login', 'read']) && typeof value.login === 'string' && value.login.length > 0
    && usageSavedPullRequestReadValid(value.read, name);
}

// Attribute each applicable Turn once. The picked range scopes the repository partition, while
// merge day selects the cohort and matched Turns can contribute from any day through the merge.
/**
 * @param {UsageRowFacts} facts
 * @param {UsageBounds} bounds
 * @param {{repository: UsageEngineFilter, branch: UsageEngineFilter, runtime: UsageEngineRuntimeFilter,
 *   read: UsagePullRequestRead|null, allTimeToday?: Date|null, includeFlows?: boolean}} options
 */
function usageAnalyzePullRequests(facts, bounds, { repository, branch, runtime, read: pullRequestRead, allTimeToday = null, includeFlows = false }) {
  const name = usageGithubRepository(repository);
  const read = name !== null && pullRequestRead?.repository.nameWithOwner.toLowerCase() === name.toLowerCase() ? pullRequestRead : null;
  const cohortBounds = allTimeToday !== null && bounds.start !== null ? { start: bounds.start, end: startOfDay(allTimeToday) } : bounds;
  const everyDay = { start: startOfDay(facts.first), end: startOfDay(facts.last) };
  const eligibleMergedIds = new Set(read?.pullRequests
    .filter(pr => pr.mergedAt !== null && usageDayInBounds(startOfDay(Date.parse(pr.mergedAt)).getTime(), cohortBounds))
    .map(pr => pr.id));
  /** @type {Map<string, UsagePullRequestTurns>} */
  const cohortPullRequests = new Map();
  /** @type {Map<string, UsagePullRequestTurns>} */
  const pullRequests = new Map();
  /** @type {Map<string, {branch: string|null, reason: string, tally: UsageTally}>} */
  const unlinked = new Map();
  /** @type {Map<string, UsageTally>} */
  const unlinkedByReason = new Map();
  /** @type {Map<string, Map<UsageRepositoryFlowOutcome, Map<string, UsageTally>>>} */
  const flows = new Map();
  // Each flow's outcome total, added Turn by Turn beside its groups as Rust's `flow.total` is.
  /** @type {Map<string, Map<UsageRepositoryFlowOutcome, UsageTally>>} */
  const flowTotals = new Map();
  const collectFlows = includeFlows && read !== null;
  const defaultBranchReason = 'Main/default-branch work';
  const noMatchReason = 'No matching PR';
  let matched = 0;
  for (let i = 0; i < facts.rows.length; i++) {
    const row = facts.rows[i];
    if (!usageRowPasses(row, runtime, repository, branch)) continue;
    const day = facts.day[i];
    const inScope = usageDayInBounds(day, bounds);
    const onCohortUsageDay = eligibleMergedIds.size > 0 && usageDayInBounds(day, everyDay);
    if (!inScope && !onCohortUsageDay) continue;
    /** @type {{reason: string, candidate?: never}|{reason: null, candidate: UsagePullRequest}} */
    let attribution;
    if (repository === null) attribution = { reason: 'Repository not recorded' };
    else if (row.branch === null) attribution = { reason: 'Branch not recorded' };
    else if (row.branch === 'main' || row.branch === 'master' || (read?.defaultBranch && row.branch === read.defaultBranch)) attribution = { reason: defaultBranchReason };
    else if (!read) attribution = { reason: 'PRs not checked' };
    else {
      // A reused branch stays ambiguous across the entire read, including PRs outside the cohort.
      const sameBranch = read.pullRequests.filter(pr => pr.headRefName === row.branch);
      const sameHead = sameBranch.filter(pr => pr.headRepository?.id === read.repository.id
        && pr.headRepository.nameWithOwner.toLowerCase() === read.repository.nameWithOwner.toLowerCase());
      if (sameBranch.some(pr => pr.headRepository === null)) attribution = { reason: 'Head repository unavailable' };
      else if (sameHead.length > 1) attribution = { reason: 'Ambiguous reused branch' };
      else if (!sameHead.length) attribution = { reason: noMatchReason };
      else {
        const candidate = sameHead[0];
        const cutoff = candidate.state === 'MERGED' ? candidate.mergedAt : candidate.closedAt;
        attribution = cutoff !== null && facts.time[i] > Date.parse(cutoff)
          ? { reason: 'Recorded after PR closed' } : { reason: null, candidate };
      }
    }
    const { reason, candidate } = attribution;
    const inCohort = onCohortUsageDay && reason === null && eligibleMergedIds.has(candidate.id);
    if (!inScope && !inCohort) continue;
    const turn = usageFactTurn(facts, i);
    if (inCohort) usageAddPullRequestTurn(cohortPullRequests, candidate, turn);
    if (!inScope) continue;
    const key = reason === null ? candidate.id : JSON.stringify([row.branch, reason]);
    if (reason !== null) {
      if (!unlinked.has(key)) unlinked.set(key, { branch: row.branch, reason, tally: usageTally() });
      // The missing branch/reason bucket was inserted immediately above.
      const group = /** @type {{branch: string|null, reason: string, tally: UsageTally}} */ (unlinked.get(key));
      usageAddTurn(group.tally, turn);
      usageAddToGroup(unlinkedByReason, reason, turn);
    } else {
      usageAddPullRequestTurn(pullRequests, candidate, turn);
      matched++;
    }
    if (collectFlows) {
      /** @type {UsageRepositoryFlowOutcome} */
      const outcome = reason === null ? 'matched' : reason === defaultBranchReason ? 'default-branch'
        : reason === noMatchReason ? 'unlinked-branch' : 'other-unlinked';
      let outcomes = flows.get(row.runtime);
      if (!outcomes) {
        outcomes = new Map();
        flows.set(row.runtime, outcomes);
      }
      let groups = outcomes.get(outcome);
      if (!groups) {
        groups = new Map();
        outcomes.set(outcome, groups);
      }
      usageAddToGroup(groups, key, turn);
      if (!flowTotals.has(row.runtime)) flowTotals.set(row.runtime, new Map());
      usageAddToGroup(/** @type {Map<UsageRepositoryFlowOutcome, UsageTally>} */ (flowTotals.get(row.runtime)), outcome, turn);
    }
  }
  const unmatched = read ? read.pullRequests.filter(pr => !pullRequests.has(pr.id)).map(pr => ({ pr,
    reason: pr.headRepository === null ? 'Head repository unavailable'
      : pr.headRepository.id !== read.repository.id || pr.headRepository.nameWithOwner.toLowerCase() !== read.repository.nameWithOwner.toLowerCase()
        ? 'Fork head repository differs' : 'No recorded matching usage',
  })) : [];
  // Each tool's other-unlinked Turns by reason, tools in flows order and reasons in code-unit order.
  const reasons = [...flows].flatMap(([tool, outcomes]) => {
    const groups = outcomes.get('other-unlinked');
    if (!groups) return [];
    /** @type {Map<string, {reason: string, turns: number, tokens: number}>} */
    const byReason = new Map();
    for (const [key, tally] of groups) {
      const reason = JSON.parse(key)[1];
      const total = byReason.get(reason) ?? { reason, turns: 0, tokens: 0 };
      total.turns += tally.turns;
      total.tokens += usageTokensProcessed(tally.tokens);
      byReason.set(reason, total);
    }
    return [[tool, [...byReason.values()].sort((a, b) => (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0))]];
  });
  const costs = [...cohortPullRequests.values()];
  const priced = costs.filter(({ tally }) => !usageAllUnpriced(tally))
    .map(({ pr, tally, tools, pricedCostByTool }) => ({ pr, cost: tally.cost, lowerBound: usageLowerBoundReasons(tally).length !== 0, tools,
      primaryTool: usagePrimaryTool(pricedCostByTool) }))
    .sort((a, b) => a.cost - b.cost || a.pr.number - b.pr.number);
  return {
    scoped: { pullRequests, unlinked, unlinkedByReason, unmatched, matched, flows, flowTotals, reasons },
    cohort: {
      merged: eligibleMergedIds.size, withUsage: costs.length, unpriced: costs.length - priced.length,
      costs, priced, partial: priced.some(({ lowerBound }) => lowerBound),
      summary: usageMergedPullRequestCostSummary(priced.map(({ cost }) => cost)),
    },
  };
}

// Each tool's priced cost, exact while every one of its priced Turns has an exact amount.
/** @typedef {Map<string, UsageCostSum>} UsagePricedCostByTool */
/** @typedef {{pr: UsagePullRequest, tally: UsageTally, tools: Set<string>, pricedCostByTool: UsagePricedCostByTool}} UsagePullRequestTurns */

// The highest priced cost, compared in exact amounts when every tool has one; a tie goes to the first tool id in code-unit order.
/** @param {UsagePricedCostByTool} pricedCostByTool */
function usagePrimaryTool(pricedCostByTool) {
  const exact = [...pricedCostByTool.values()].every(({ approximate }) => approximate === null);
  /** @template T @param {T} a @param {T} b */
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...pricedCostByTool].sort(([a, aCost], [b, bCost]) => (exact ? order(bCost.nanodollars, aCost.nanodollars) : usageDollars(bCost) - usageDollars(aCost)) || order(a, b))[0][0];
}

/**
 * @param {Map<string, UsagePullRequestTurns>} groups
 * @param {UsagePullRequest} pr
 * @param {UsageTurnFact} turn
 */
function usageAddPullRequestTurn(groups, pr, turn) {
  let group = groups.get(pr.id);
  if (!group) {
    group = { pr, tally: usageTally(), tools: new Set(), pricedCostByTool: new Map() };
    groups.set(pr.id, group);
  }
  usageAddTurn(group.tally, turn);
  const { runtime } = turn.row;
  group.tools.add(runtime);
  const { price } = turn;
  if (!price.unpriced) {
    if (!group.pricedCostByTool.has(runtime)) group.pricedCostByTool.set(runtime, usageCostSum());
    // The missing tool sum was inserted immediately above.
    usageAddCost(/** @type {UsageCostSum} */ (group.pricedCostByTool.get(runtime)), price.exact && usageExactTotal(price.exact), price.cost);
  }
}

const USAGE_PR_COST_MIN_PRICED = 5;

/** @param {readonly number[]} sortedCosts */
function usageMergedPullRequestCostSummary(sortedCosts) {
  if (sortedCosts.length < USAGE_PR_COST_MIN_PRICED) return null;
  const total = sortedCosts.reduce((sum, cost) => sum + cost, 0);
  return { total, median: /** @type {number} */ (quantileOfSorted(sortedCosts, 50)),
    p85: /** @type {number} */ (quantileOfSorted(sortedCosts, 85)),
    mean: total / sortedCosts.length,
    topThreeShare: total === 0 ? null : sortedCosts.slice(-3).reduce((sum, cost) => sum + cost, 0) / total };
}

// A repository-scoped issue reference. Legacy rows use their display repository.
/** @param {UsageRow} row */
function usageWorkItemRef(row) {
  const decision = row.codexWorkItem;
  if (decision !== undefined) return decision === 'unattributed' || decision.startsWith('jira:') ? null : decision;
  if (row.repository === null) return null;
  const match = USAGE_JOB_BRANCH.exec(row.branch ?? '')
    || (row.runtime === 'antigravity' ? null : USAGE_JOB_FOLDERS.map((pattern) => pattern.exec(row.workingDirectory)).find(Boolean));
  return match ? `${row.repository.toLowerCase()}#${match[1]}` : null;
}

/** @param {string|null} branch @returns {string|null} */
function usageJiraWorkItemRef(branch) {
  if (branch === null) return null;
  const keys = new Set([...branch.matchAll(/(?:^|[^\p{L}\p{N}])([A-Z][A-Z0-9]+-[1-9][0-9]*)(?=$|[^\p{L}\p{N}])/gu)].map(match => match[1]));
  return keys.size === 1 ? [...keys][0] : null;
}

/** @param {UsageRow} row */
function usageJiraTurnWorkItemRef(row) {
  const decision = row.codexWorkItem;
  if (decision === undefined) return usageJiraWorkItemRef(row.branch);
  return decision.startsWith('jira:') ? decision.slice('jira:'.length) : null;
}

/** @param {UsageRow} row */
function usageNamedWorkItemRef(row) {
  return usageWorkItemRef(row) ?? usageJiraTurnWorkItemRef(row);
}

// A Project work item key `<owner>/<name>#<n>` in usageWorkItemRef's form, or null when it carries no
// issue number a Turn could name.
/** @param {string} key */
function usageWorkItemKeyRef(key) {
  const at = key.lastIndexOf('#');
  const number = key.slice(at + 1);
  return at > 0 && USAGE_ISSUE_NUMBER.test(number) ? `github.com/${key.slice(0, at).toLowerCase()}#${number}` : null;
}

// The repositories the Project's own keys name, in usageWorkItemRef's lowercased github.com/<owner>/<name>.
/** @param {readonly UsageWorkItem[]} workItems */
function usageProjectRepositories(workItems) {
  /** @type {Set<string>} */
  const repositories = new Set();
  for (const item of workItems) {
    const ref = usageWorkItemKeyRef(item.key);
    if (ref !== null) repositories.add(ref.slice(0, ref.lastIndexOf('#')));
  }
  return repositories;
}

// Every delivered item completed on a local calendar day from start to end inclusive; null bounds ('all')
// take every delivered item.
/** @param {readonly UsageWorkItem[]} workItems @param {Date|null} start @param {Date|null} end */
function usageDeliveredCohort(workItems, start, end) {
  return new Set(workItems.filter((item) => {
    if (!item.delivered) return false;
    // usageLoadedWorkItems takes delivered membership from getCompleted's dated cohort.
    const completionDate = /** @type {Date} */ (item.completionDate);
    // usageRangeBounds and aggregateUsage produce Date/Date or null/null bounds together.
    return start === null || (startOfDay(completionDate) >= start && startOfDay(completionDate) <= /** @type {Date} */ (end));
  }));
}

/** @typedef {{perItem: Map<string, UsageTally>, matchedItemTools: Map<UsageWorkItem, Set<string>>}} UsageWorkItemTallies */
/** @param {UsageWorkItemTallies} tallies @param {UsageWorkItem} item @param {UsageTurnFact} turn */
function usageAddWorkItemTurn({ perItem, matchedItemTools }, item, turn) {
  usageAddToGroup(perItem, item.key, turn);
  let tools = matchedItemTools.get(item);
  if (!tools) matchedItemTools.set(item, tools = new Set());
  tools.add(turn.row.runtime);
}

// Usage per delivered work item for one selection. `workItems` is [{ key, completionDate, delivered }]
// for every loaded item; filters and prices are aggregateUsage's. In GitHub mode, `lines` splits the Turns
// aggregateUsage counts for the same selection three ways, so their tallies always sum to its total:
// workItems (the Turn names an item on the Project, of which notDelivered names one not delivered),
// otherRepositories (a repository with no item on the Project, or none: byOtherRepository keyed as
// aggregateUsage's byRepository) and noWorkItem (a Project repository, no item named). `projectRepositories`
// counts the distinct repositories the Project's own keys name, for the label on noWorkItem's line.
// In Jira mode otherRepositories/byOtherRepository hold every unjoined Turn; noWorkItem stays empty
// and projectRepositories is zero. The cohort is every delivered item, completed inside the range unless
// it is 'all'; perItem tallies each cohort item's filtered Turns on any date, keyed by its key, and `joined`
// counts the cohort items it holds. Matched tools keep the actual assigned item identity even when keys repeat.
// A selected start type tallies its own lifetime matches within the same cohort.
/** @param {readonly UsageRow[]} rows @param {readonly UsageWorkItem[]} workItems @param {UsageRange} range @param {UsageEngineRuntimeFilter} runtime @param {UsageEngineFilter} repo @param {UsageEngineFilter} branch @param {UsagePrices} prices @param {Date} today @param {UsageWorkItemSource} [source] @param {UsageRowFacts} [facts] @param {UsageStartType|typeof USAGE_FILTER_ALL} [startType] */
function joinUsageToWorkItems(rows, workItems, range, runtime, repo, branch, prices, today, source = 'github', facts = usageRowFacts(rows, prices), startType = USAGE_FILTER_ALL) {
  const { start, end } = usageRangeBounds(range.preset, range.from, today);
  // 'all' spans every Turn, as aggregateUsage's first-to-last usage day does.
  /** @param {number} day */
  const inRange = (day) => start === null || (day >= start.getTime() && day <= end.getTime());
  /** @type {Map<string, UsageWorkItem>} */
  const byRef = new Map();
  /** @type {Set<UsageWorkItem>} */
  const ambiguousItems = new Set();
  for (const item of workItems) {
    const ref = source === 'jira' ? item.key : usageWorkItemKeyRef(item.key);
    if (ref !== null) {
      const previous = byRef.get(ref);
      if (previous) {
        ambiguousItems.add(previous);
        ambiguousItems.add(item);
      }
      byRef.set(ref, item);
    }
  }
  const groups = parentChildGroups(workItems, item => Boolean(item.parentItem), item => Boolean(item.childSplit));
  /** @type {UsageParentRecord[]} */
  const parents = [];
  /** @type {Map<UsageWorkItem, {record: UsageParentRecord, matched: Set<UsageWorkItem>}>} */
  const childParents = new Map();
  for (const { key, children, parents: loadedParents, ambiguous: duplicate } of groups) {
    const ambiguous = duplicate || children.some(child => ambiguousItems.has(child));
    /** @type {UsageParentRecord} */
    const record = { key, summary: loadedParents.length === 1 ? loadedParents[0].summary ?? '' : '', parentMissing: loadedParents.length === 0,
      loadedChildren: ambiguous ? null : children.length, matchedChildren: ambiguous ? null : 0, tally: ambiguous ? null : usageTally() };
    parents.push(record);
    if (!ambiguous) {
      const group = { record, matched: new Set() };
      for (const child of children) childParents.set(child, group);
    }
  }
  const repositories = source === 'jira' ? new Set() : usageProjectRepositories(workItems);
  const cohort = usageDeliveredCohort(workItems, start, end);
  /** @type {{workItems: UsageTally, notDelivered: UsageTally, otherRepositories: UsageTally, byOtherRepository: Map<string|null, UsageTally>, noWorkItem: UsageTally}} */
  const lines = { workItems: usageTally(), notDelivered: usageTally(), otherRepositories: usageTally(), byOtherRepository: new Map(), noWorkItem: usageTally() };
  /** @type {UsageWorkItemTallies} */
  const all = { perItem: new Map(), matchedItemTools: new Map() };
  /** @type {UsageWorkItemTallies|undefined} */
  const selected = startType === USAGE_FILTER_ALL ? undefined : { perItem: new Map(), matchedItemTools: new Map() };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!usageRowPasses(row, runtime, repo, branch)) continue;
    const ref = source === 'jira' ? usageJiraTurnWorkItemRef(row) : usageWorkItemRef(row);
    const item = ref === null ? undefined : byRef.get(ref);
    const turn = usageFactTurn(facts, i);
    if (item && cohort.has(item)) {
      usageAddWorkItemTurn(all, item, turn);
      if (selected && row.startType === startType) usageAddWorkItemTurn(selected, item, turn);
    }
    if (!inRange(facts.day[i])) continue;
    if (item) {
      const parent = childParents.get(item);
      if (parent) {
        usageAddTurn(/** @type {UsageTally} */ (parent.record.tally), turn);
        parent.matched.add(item);
        parent.record.matchedChildren = parent.matched.size;
      }
      usageAddTurn(lines.workItems, turn);
      if (!item.delivered) usageAddTurn(lines.notDelivered, turn);
    } else if (source === 'jira' || row.repository === null || !repositories.has(row.repository.toLowerCase())) {
      usageAddTurn(lines.otherRepositories, turn);
      usageAddToGroup(lines.byOtherRepository, row.repository, turn);
    } else {
      usageAddTurn(lines.noWorkItem, turn);
    }
  }
  return { lines, ...all, selected, cohort, cohortSize: cohort.size, joined: all.perItem.size, projectRepositories: repositories.size, parents };
}

// joinUsageToWorkItems over the work items a summary query carries, decoded: `workItems` holds the cohort, each
// reference's item and the parent groups, as Rust receives them, in place of the loaded items.
/** @param {readonly UsageRow[]} rows @param {{byRef: Map<string, UsageWorkItem>, groups: {ambiguous: boolean, children: UsageWorkItem[]}[], cohort: Set<UsageWorkItem>, projectRepositories: Set<string>}} workItems @param {UsageRange} range @param {UsageEngineRuntimeFilter} runtime @param {UsageEngineFilter} repo @param {UsageEngineFilter} branch @param {UsagePrices} prices @param {Date} today @param {UsageWorkItemSource} [source] @param {UsageRowFacts} [facts] @param {UsageStartType|typeof USAGE_FILTER_ALL} [startType] */
function usageJoinDecodedWorkItems(rows, workItems, range, runtime, repo, branch, prices, today, source = 'github', facts = usageRowFacts(rows, prices), startType = USAGE_FILTER_ALL) {
  const { start, end } = usageRangeBounds(range.preset, range.from, today, range.to);
  // 'all' spans every Turn, as aggregateUsage's first-to-last usage day does.
  /** @param {number} day */
  const inRange = (day) => start === null || (day >= start.getTime() && day <= end.getTime());
  const { byRef, groups, cohort } = workItems;
  /** @type {UsageParentRecord[]} */
  const parents = [];
  /** @type {Map<UsageWorkItem, {record: UsageParentRecord, matched: Set<UsageWorkItem>}>} */
  const childParents = new Map();
  for (const { children, ambiguous } of groups) {
    /** @type {UsageParentRecord} */
    const record = { loadedChildren: ambiguous ? null : children.length, matchedChildren: ambiguous ? null : 0, tally: ambiguous ? null : usageTally() };
    parents.push(record);
    if (!ambiguous) {
      const group = { record, matched: new Set() };
      for (const child of children) childParents.set(child, group);
    }
  }
  const repositories = source === 'jira' ? new Set() : workItems.projectRepositories;
  /** @type {{workItems: UsageTally, notDelivered: UsageTally, otherRepositories: UsageTally, byOtherRepository: Map<string|null, UsageTally>, noWorkItem: UsageTally}} */
  const lines = { workItems: usageTally(), notDelivered: usageTally(), otherRepositories: usageTally(), byOtherRepository: new Map(), noWorkItem: usageTally() };
  /** @type {UsageWorkItemTallies} */
  const all = { perItem: new Map(), matchedItemTools: new Map() };
  /** @type {UsageWorkItemTallies|undefined} */
  const selected = startType === USAGE_FILTER_ALL ? undefined : { perItem: new Map(), matchedItemTools: new Map() };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!usageRowPasses(row, runtime, repo, branch)) continue;
    const ref = source === 'jira' ? usageJiraTurnWorkItemRef(row) : usageWorkItemRef(row);
    const item = ref === null ? undefined : byRef.get(ref);
    const turn = usageFactTurn(facts, i);
    if (item && cohort.has(item)) {
      usageAddWorkItemTurn(all, item, turn);
      if (selected && row.startType === startType) usageAddWorkItemTurn(selected, item, turn);
    }
    if (!inRange(facts.day[i])) continue;
    if (item) {
      const parent = childParents.get(item);
      if (parent) {
        usageAddTurn(/** @type {UsageTally} */ (parent.record.tally), turn);
        parent.matched.add(item);
        parent.record.matchedChildren = parent.matched.size;
      }
      usageAddTurn(lines.workItems, turn);
      if (!item.delivered) usageAddTurn(lines.notDelivered, turn);
    } else if (source === 'jira' || row.repository === null || !repositories.has(row.repository.toLowerCase())) {
      usageAddTurn(lines.otherRepositories, turn);
      usageAddToGroup(lines.byOtherRepository, row.repository, turn);
    } else {
      usageAddTurn(lines.noWorkItem, turn);
    }
  }
  return { lines, ...all, selected, cohort, cohortSize: cohort.size, joined: all.perItem.size, projectRepositories: repositories.size, parents };
}

  // ── what the Rust commands answer, worked out by the engine above ───────────────────────────────

  const dateParts = (date) => date.split('-').map(Number);
  const localDay = (date) => { const [year, month, day] = dateParts(date); return usageLocalDay(year, month - 1, day); };
  const localNoon = (date) => { const [year, month, day] = dateParts(date); return new Date(year, month - 1, day, 12); };
  const filterOf = (filter) => (filter.kind === 'all' ? USAGE_FILTER_ALL : filter.kind === 'unattributed' ? null : filter.value);
  const betweenRange = ({ from, to }) => ({ preset: 'between', from: localDay(from), to: localDay(to) });

  const tallyOf = (tally) => ({ ...tally, sessions: tally.sessions.size, workingDirectories: tally.workingDirectories.size });
  const pairsOf = (map, key = (k) => k) => [...map].map(([k, tally]) => [key(k), tallyOf(tally)]);
  const dateOf = (date) => (date === null ? null : usageLocalDate(date));
  const dateOfMs = (ms) => usageLocalDate(new Date(ms));
  const exactOf = (amount) => (amount === null ? null : String(amount));
  const nullFirst = (a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1);

  function sessionsOf(a, limit) {
    const ranked = usageRankSessions(a.sessionSelection);
    return {
      ranked: (limit === null ? ranked : ranked.slice(0, limit)).map(({ sessionId, tally, runtimes, repositories, first, workItems }) => ({
        id: sessionId, tally: tallyOf(tally), runtimes: [...runtimes].sort(), repositories: [...repositories].sort(nullFirst), firstMs: first, workItems,
      })),
      count: ranked.length,
      unpriced: ranked.filter(({ tally }) => usageAllUnpriced(tally)).length,
    };
  }

  function figuresOf(a, limit) {
    return {
      start: dateOf(a.start), end: dateOf(a.end), dayCount: a.dayCount,
      days: a.days && a.days.map(({ day, tally }) => [usageLocalDate(day), tallyOf(tally)]),
      total: tallyOf(a.total),
      byWeek: pairsOf(a.byWeek, dateOfMs), byMonth: pairsOf(a.byMonth, dateOfMs), byModel: pairsOf(a.byModel),
      byRepository: pairsOf(a.byRepository), byThread: pairsOf(a.byThread), byAgentType: pairsOf(a.byAgentType), byStartType: pairsOf(a.byStartType),
      sessions: sessionsOf(a, limit),
      byWeekdayHour: a.byWeekdayHour,
      byToolWorkItemCost: [...a.byToolWorkItemCost],
      comparisonCost: a.comparisonCost ? { total: exactOf(a.comparisonCost.total), byRepository: [...a.comparisonCost.byRepository].map(([repository, amount]) => [repository, exactOf(amount)]) } : null,
      tokensProcessed: a.tokensProcessed, cacheHitRatio: a.cacheHitRatio, averageCostPerDay: a.averageCostPerDay,
    };
  }

  function sessionDetailOf(selection, sessionId) {
    const detail = usageSessionDetail(selection, sessionId);
    return detail && {
      tally: tallyOf(detail.tally), byModel: pairsOf(detail.byModel),
      days: detail.days.map(({ day, tally, first, last }) => ({ day: dateOfMs(day), tally: tallyOf(tally), first, last })),
      byWorkItem: pairsOf(detail.byWorkItem), turns: detail.turns,
    };
  }

  function allowanceOf(readings, range, today, runtime) {
    const scoped = runtime === USAGE_FILTER_ALL ? readings : readings.filter((reading) => reading.runtime === runtime);
    const { start, end, dayCount, days } = usageAllowanceDays(scoped, range, today);
    return { start: dateOf(start), end: dateOf(end), dayCount, days: days && days.map(({ day, peak, resets }) => ({ day: usageLocalDate(day), peak, resets })) };
  }

  const flowKey = (key) => {
    if (!key.startsWith('[')) return { pullRequestId: key };
    const [branch, reason] = JSON.parse(key);
    return { branch, reason };
  };
  const withTools = ({ pr, tally, tools }) => ({ id: pr.id, tally: tallyOf(tally), tools: [...tools] });

  function pullRequestsOf({ scoped, cohort }) {
    return {
      scoped: {
        pullRequests: [...scoped.pullRequests.values()].map(withTools),
        unlinked: [...scoped.unlinked.values()].map(({ branch, reason, tally }) => ({ branch, reason, tally: tallyOf(tally) })),
        unlinkedByReason: pairsOf(scoped.unlinkedByReason),
        unmatched: scoped.unmatched.map(({ pr, reason }) => ({ id: pr.id, reason })),
        matched: scoped.matched,
        flows: [...scoped.flows].map(([runtime, outcomes]) => [runtime, [...outcomes].map(([outcome, byKey]) => [outcome, pairsOf(byKey, flowKey)])]),
        reasons: scoped.reasons,
      },
      cohort: {
        merged: cohort.merged, withUsage: cohort.withUsage, unpriced: cohort.unpriced,
        costs: cohort.costs.map(withTools),
        priced: cohort.priced.map(({ pr, cost, lowerBound, tools, primaryTool }) => ({ id: pr.id, cost, lowerBound, tools: [...tools], primaryTool })),
        partial: cohort.partial,
      },
    };
  }

  function workItemsOf(joined, items) {
    const tallies = ({ perItem, matchedItemTools }) => ({
      perItem: pairsOf(perItem),
      matchedItemTools: [...matchedItemTools].map(([item, tools]) => [items.indexOf(item), [...tools]]),
    });
    const { lines } = joined;
    return {
      lines: {
        workItems: tallyOf(lines.workItems), notDelivered: tallyOf(lines.notDelivered), otherRepositories: tallyOf(lines.otherRepositories),
        byOtherRepository: pairsOf(lines.byOtherRepository), noWorkItem: tallyOf(lines.noWorkItem),
      },
      ...tallies(joined),
      selected: joined.selected ? tallies(joined.selected) : null,
      joined: joined.joined,
      parents: joined.parents.map(({ matchedChildren, tally }) => ({ matchedChildren, tally: tally === null ? null : tallyOf(tally) })),
    };
  }

  // The pull request read a query carries, as the page's own read: its head class says which repository the head is in.
  function pullRequestReadOf(read, repository) {
    const name = usageGithubRepository(repository);
    if (read === null || name === null) return null;
    const head = { same: { id: 'R_reference', nameWithOwner: name }, fork: { id: 'R_fork', nameWithOwner: `fork/${name.split('/')[1]}` }, unavailable: null };
    const instant = (ms) => (ms === null ? null : new Date(ms).toISOString());
    return { defaultBranch: read.defaultBranch, repository: { id: 'R_reference', nameWithOwner: name },
      pullRequests: read.pullRequests.map((pr) => ({ id: pr.id, number: pr.number, headRefName: pr.headRefName, headRepository: head[pr.head],
        state: pr.state, mergedAt: instant(pr.mergedAtMs), closedAt: instant(pr.closedAtMs) })) };
  }

  // The work items a query carries: its cohort, references and parent groups are the page's own, decided before it asks.
  function workItemsDecoded(workItems) {
    const items = workItems.items.map(({ key, delivered }) => ({ key, delivered }));
    return {
      source: workItems.source, startType: workItems.startType, items,
      cohort: new Set(items.filter((_, i) => workItems.items[i].inCohort)),
      byRef: new Map(workItems.refs.map(([ref, index]) => [ref, items[index]])),
      groups: workItems.parents.map(({ children }) => ({ ambiguous: children === null, children: children === null ? [] : children.map((index) => items[index]) })),
      projectRepositories: new Set(workItems.projectRepositories),
    };
  }

  // The selection a query names over a usage file's text, with the figures of its range.
  function selectionOf(query, text) {
    const parsed = parseUsageJsonl(text);
    if (parsed.corrupt) throw parsed.reason;
    const rows = parsed.rows;
    const range = query.range.kind === 'all' ? { preset: 'all', from: null, to: null } : betweenRange(query.range);
    const today = localNoon(query.today);
    const runtime = query.runtime === null ? USAGE_FILTER_ALL : query.runtime;
    const repo = filterOf(query.repository);
    const branch = filterOf(query.branch);
    const facts = usageRowFacts(rows, USAGE_PRICES);
    const figures = aggregateUsage(rows, range, repo, branch, USAGE_PRICES, today, runtime, facts, query.comparisonCost);
    return { parsed, rows, range, today, runtime, repo, branch, facts, figures };
  }

  function pullRequestWork(query, { range, today, runtime, repo, branch, facts, figures }) {
    const includeFlows = Number.isSafeInteger(figures.tokensProcessed) && figures.tokensProcessed > 0;
    return usageAnalyzePullRequests(facts, figures, {
      repository: repo, branch, runtime, read: pullRequestReadOf(query.pullRequests.read, repo),
      allTimeToday: range.preset === 'all' ? today : null, includeFlows,
    });
  }

  function summary(query, text) {
    const selection = selectionOf(query, text);
    const { parsed, rows, range, today, runtime, repo, branch, facts, figures } = selection;
    const readings = parsed.allowanceReadings ?? [];
    const limit = query.sessionLimit;
    const aggregateOver = (period, comparisonCost) => aggregateUsage(rows, period, repo, branch, USAGE_PRICES, today, runtime, facts, comparisonCost);
    const baseline = query.baseline && aggregateOver(betweenRange(query.baseline));
    const comparison = query.comparison && aggregateOver(betweenRange(query.comparison), true);
    const day = query.costDay && aggregateOver({ preset: 'between', from: localDay(query.costDay), to: localDay(query.costDay) });
    const decoded = query.workItems && workItemsDecoded(query.workItems);
    return JSON.parse(JSON.stringify({
      figures: figuresOf(figures, limit),
      baseline: baseline ? { total: tallyOf(baseline.total), tokensProcessed: baseline.tokensProcessed } : null,
      comparison: comparison ? figuresOf(comparison, limit) : null,
      branches: usageBranchesInSelection(rows, figures, repo, runtime, facts),
      paths: [...figures.byRepository].map(([repository, tally]) => [repository, [...tally.workingDirectories].sort()]),
      allowance: allowanceOf(readings, range, today, runtime),
      costDay: day ? { total: tallyOf(day.total), sessions: sessionsOf(day, null) } : null,
      session: query.session ? sessionDetailOf((day ?? figures).sessionSelection, query.session) : null,
      pullRequests: query.pullRequests ? pullRequestsOf(pullRequestWork(query, selection)) : null,
      workItems: decoded ? workItemsOf(usageJoinDecodedWorkItems(rows, decoded, range, runtime, repo, branch, USAGE_PRICES, today, decoded.source,
        facts, decoded.startType ?? USAGE_FILTER_ALL), decoded.items) : null,
    }));
  }

  // ── what the page receives: Rust's `SummaryWire` and `usage_page` (src-tauri/src/usage/summary.rs) ──
  const USAGE_PAGE_LENGTH = 100;
  const pageOf = (items, offset) => {
    const start = Math.min(offset, items.length);
    return { items: items.slice(start, Math.min(start + USAGE_PAGE_LENGTH, items.length)), total: items.length };
  };
  // Unlinked rows by branch in UTF-16 code units, a row with no branch last; the sort is stable.
  const unlinkedInOrder = (rows) => [...rows].sort(({ branch: a }, { branch: b }) =>
    (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1));
  const recordedSize = ({ counts }) => counts.input + (counts.cacheRead ?? 0) + (counts.cacheWrite ?? 0) + (counts.output ?? 0);

  // Each day's tools in code-unit order, from each tool's own aggregate over the selected period, or null past the day limit.
  function dailyByToolOf({ rows, range, today, runtime, repo, branch, facts, figures }) {
    if (figures.days === null) return null;
    const tools = [...new Set(rows.map((row) => row.runtime))].sort().filter((tool) => runtime === USAGE_FILTER_ALL || runtime === tool);
    const perTool = tools.map((tool) => [tool, aggregateUsage(rows, range, repo, branch, USAGE_PRICES, today, tool, facts).days]);
    return figures.days.flatMap(({ day }, i) => perTool.flatMap(([tool, days]) => {
      const { tally } = days[i];
      return tally.turns === 0 ? [] : [{
        day: usageLocalDate(day), runtime: tool, turns: tally.turns, tokens: usageTokensProcessed(tally.tokens), cost: tally.cost, costComplete: usageLowerBoundReasons(tally).length === 0,
      }];
    }));
  }

  // `[turns, sessions]` pairs, ascending, over every session in the selection before the limit cut.
  function sessionTurnsOf({ sessionSelection }) {
    const counts = new Map();
    for (const { tally } of usageRankSessions(sessionSelection)) counts.set(tally.turns, (counts.get(tally.turns) ?? 0) + 1);
    return [...counts].sort(([a], [b]) => a - b);
  }

  // The summary as the page receives it, from the uncut `answer` to `query` over `text`: each long list cut to its first
  // page with its total, no repository paths, and each flow's outcome total, added Turn by Turn from `text`.
  function wire(answer, query, text) {
    const { costDay, session, pullRequests } = answer;
    const selection = selectionOf(query, text);
    const totals = pullRequests && pullRequestWork(query, selection).scoped.flowTotals;
    const scopedOf = (scoped) => ({
      pullRequests: scoped.pullRequests,
      unlinked: pageOf(unlinkedInOrder(scoped.unlinked), 0),
      unlinkedBranches: scoped.unlinkedByReason.map(([reason]) => [reason, scoped.unlinked.filter((row) => row.reason === reason && row.branch !== null).length]),
      unlinkedByReason: scoped.unlinkedByReason,
      unmatched: scoped.unmatched,
      matched: scoped.matched,
      flows: scoped.flows.map(([runtime, outcomes]) => [runtime, outcomes.map(([outcome, groups]) => [outcome, {
        tally: tallyOf(totals.get(runtime).get(outcome)), groups: outcome === 'matched' ? groups : [],
        ...(outcome === 'other-unlinked' && { reasons: scoped.reasons.find(([tool]) => tool === runtime)[1] }),
      }])]),
    });
    return JSON.parse(JSON.stringify({
      figures: answer.figures,
      dailyByTool: dailyByToolOf(selection),
      sessionTurns: sessionTurnsOf(selection.figures),
      baseline: answer.baseline,
      comparison: answer.comparison,
      branches: { ...pageOf(answer.branches, 0), pickedHasUsage: query.branch.kind === 'value' ? answer.branches.includes(query.branch.value) : null },
      allowance: answer.allowance,
      costDay: costDay && { total: costDay.total, sessions: { ...costDay.sessions, ranked: pageOf(costDay.sessions.ranked, 0).items } },
      session: session && {
        tally: session.tally, byModel: session.byModel, days: session.days, byWorkItem: session.byWorkItem,
        turns: pageOf(session.turns, 0), peak: session.turns.reduce((peak, turn) => Math.max(peak, recordedSize(turn)), 0),
      },
      pullRequests: pullRequests && { scoped: scopedOf(pullRequests.scoped), cohort: pullRequests.cohort },
      workItems: answer.workItems,
    }));
  }

  // A page of `list` from `offset`, from the uncut `answer` to `query`, each list in the order `wire` answers it.
  function page(answer, query, list, offset) {
    switch (list.kind) {
      case 'branches': {
        // Rust's `to_lowercase().contains`: the two agree for the test data, not proven across all of Unicode.
        const search = list.search.toLowerCase();
        return pageOf(answer.branches.filter((branch) => branch.toLowerCase().includes(search)), offset);
      }
      case 'paths':
        return pageOf(list.repositories.flatMap((sent) => {
          const found = answer.paths.find(([repository]) => repository === sent);
          return found ? found[1].map((path) => [sent, path]) : [];
        }), offset);
      case 'unlinked': {
        const scoped = answer.pullRequests?.scoped;
        if (!scoped) return pageOf([], offset);
        const rows = unlinkedInOrder(scoped.unlinked);
        if (list.flow === null) return pageOf(rows, offset);
        const groups = scoped.flows.find(([runtime]) => runtime === list.flow.runtime)?.[1]
          .find(([outcome]) => outcome === list.flow.outcome)?.[1] ?? [];
        const byKey = new Map(groups.map(([key, tally]) => [JSON.stringify([key.branch, key.reason]), tally]));
        return pageOf(rows.flatMap(({ branch, reason }) => {
          const tally = byKey.get(JSON.stringify([branch, reason]));
          return tally === undefined ? [] : [{ branch, reason, tally }];
        }), offset);
      }
      case 'daySessions':
        return pageOf(answer.costDay?.sessions.ranked ?? [], offset);
      case 'sessionTurns':
        return pageOf(answer.session?.turns ?? [], offset);
    }
  }

  // What the Usage view reads of the whole store before its first summary.
  function extent(text) {
    const parsed = parseUsageJsonl(text);
    if (parsed.corrupt) throw parsed.reason;
    const instants = parsed.rows.map(({ timestamp }) => Date.parse(timestamp));
    const readingInstants = (parsed.allowanceReadings ?? []).map(({ timestamp }) => Date.parse(timestamp));
    const bounds = (list) => (list.length ? [Math.min(...list), Math.max(...list)] : [null, null]);
    const counts = new Map();
    for (const { runtime } of parsed.allowanceReadings ?? []) counts.set(runtime, (counts.get(runtime) ?? 0) + 1);
    const named = parsed.rows.map(({ repository }) => repository).filter((repository) => repository !== null && repository.trim() !== '');
    const [firstMs, lastMs] = bounds(instants);
    const [allowanceFirstMs, allowanceLastMs] = bounds(readingInstants);
    return {
      displayName: parsed.header.displayName === '' ? null : parsed.header.displayName,
      turns: parsed.rows.length,
      allowanceByRuntime: [...counts].sort(([a], [b]) => (a < b ? -1 : 1)),
      firstMs, lastMs, allowanceFirstMs, allowanceLastMs,
      runtimes: [...new Set(parsed.rows.map(({ runtime }) => runtime))].sort(),
      repositories: [...new Set(named)].sort(),
      unattributedRepository: named.length < parsed.rows.length,
    };
  }

  return {
    summary, wire, page, extent, USAGE_FILTER_ALL, USAGE_PRICES, USAGE_ANTIGRAVITY_MODELS, USAGE_CLAUDE_LONG_CONTEXT, parseUsageJsonl, priceTurn,
    usageRowFacts, aggregateUsage, usageAnalyzePullRequests, usageWorkItemRef, joinUsageToWorkItems, usageRankSessions,
    usageSessionDetail, usageBranchesInSelection, usageAllowanceDays, dailyByToolOf, sessionTurnsOf,
  };
}
