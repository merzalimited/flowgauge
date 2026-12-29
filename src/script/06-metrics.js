// ============================================================================
// METRICS CALCULATIONS
// ============================================================================

/** @param {number} ms @param {ForecastDateWindow} window */
function qualityDateInWindow(ms, window) {
  return (window.from == null || ms >= +window.from) && (window.to == null || ms <= +window.to);
}

// Quality cards use the selected delivery cohort even when the global date filter
// would hide an undatable item. A missing date must block a rate, not shrink it.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window @param {QualityDeliveryDependencies} dependencies */
function qualityDeliveryContext(rows, window, { completedRowsOf, isCompleted: completed, isCancelled: cancelled, completionDateOf, statusCategoryOf }) {
  /** @param {Date|null} value */
  const validMs = value => value == null ? null : (Number.isFinite(+value) ? +value : null);
  const selected = rows || [];
  const completedRows = completedRowsOf(selected).filter(row => {
    const ms = validMs(completionDateOf(row));
    return ms != null && qualityDateInWindow(ms, window);
  });
  const undatedDeliveries = [];
  let missingCreatedCount = 0;
  let missingCompletionCount = 0;
  let missingJiraCompletionCount = 0;
  let missingGithubCompletionCount = 0;
  for (const row of selected) {
    if (cancelled(row)) continue;
    const delivery = validMs(completionDateOf(row));
    const created = validMs(row.created);
    const githubCandidate = row.github != null &&
      ((row.github.state === 'CLOSED' && row.github.stateReason === 'COMPLETED') ||
       (row.github.state === 'OPEN' && statusCategoryOf(row) === 'done'));
    if (delivery == null) {
      if ((completed(row) || githubCandidate) && (window.to == null || created == null || created <= +window.to)) {
        undatedDeliveries.push(row);
        missingCompletionCount++;
        if (row.github != null) missingGithubCompletionCount++;
        else missingJiraCompletionCount++;
      }
    } else if (created == null && completed(row) && qualityDateInWindow(delivery, window)) {
      undatedDeliveries.push(row);
      missingCreatedCount++;
    }
  }
  return {
    completed: completedRows, undatedDeliveries,
    missingCreatedCount,
    missingCompletionCount,
    missingJiraCompletionCount,
    missingGithubCompletionCount,
    reason: missingCompletionCount ? 'missing-completion' : (missingCreatedCount ? 'missing-created' : null),
  };
}

/** @param {number} numerator @param {number} denominator @param {number} unavailableCount @param {string} reason */
function partialQualityRate(numerator, denominator, unavailableCount, reason) {
  return {
    partial: true, numerator, denominator, percent: null, unavailableCount, reason,
    lowerPercent: Math.floor(1000 * numerator / denominator) / 10,
    upperPercent: Math.ceil(1000 * (numerator + unavailableCount) / denominator) / 10,
  };
}

// A return needs classifiable history through first delivery, even if a backward move was observed.
/** @param {readonly NormalizedIssue[]} completedRows @param {QualityReturnedDependencies} dependencies */
function qualityHistory(completedRows, { inputFormat, stageIndexOf, categoryOf, completionDateOf }) {
  const confirmed = [];
  const missing = [];
  let reason = null;
  for (const row of completedRows) {
    if (inputFormat === 'snapshot') {
      missing.push(row);
      reason = 'snapshot-history';
      continue;
    }
    if ((row.invalidTransitionRows ?? 0) > 0) {
      missing.push(row);
      reason = 'malformed-history';
      continue;
    }
    // The delivered cohort has already passed the completion-date gate.
    const delivery = +/** @type {Date} */ (completionDateOf(row));
    const timeline = (row.transitions || []).slice().sort((a, b) => +a.at - +b.at);
    if (!timeline.length) {
      missing.push(row);
      reason ||= 'missing-history';
      continue;
    }
    let returned = false;
    let gap = false;
    let unknown = false;
    let priorTo = null;
    for (const transition of timeline) {
      const at = +transition.at;
      if (!Number.isFinite(at)) { gap = true; continue; }
      if (at >= delivery) break;
      const from = String(transition.from || '').trim();
      const to = String(transition.to || '').trim();
      // The first GitHub blank-from move places the issue on this Project's board.
      if ((!from && (priorTo != null || (!row.github && (!row.created || at > +row.created)))) ||
          (priorTo != null && from !== priorTo)) gap = true;
      if (!to) gap = true;
      if (from && to && categoryOf(to) !== 'abandoned') {
        const fromIndex = stageIndexOf(from);
        const toIndex = stageIndexOf(to);
        if (fromIndex == null || toIndex == null || categoryOf(from) == null || categoryOf(to) == null) unknown = true;
        else if (toIndex < fromIndex) returned = true;
      }
      priorTo = to;
    }
    if (row.github?.unrecordedStatus ||
        (categoryOf(row.status) === 'done' &&
         !timeline.some(t => +t.at <= delivery && categoryOf(t.to) === 'done'))) gap = true;
    if (gap || unknown) {
      missing.push(row);
      reason ||= gap ? 'partial-history' : 'unknown-stage';
    } else if (returned) confirmed.push(row);
  }
  return { confirmed, missing, reason };
}

/** @param {readonly NormalizedIssue[]} completedRows @param {QualityReturnedDependencies} dependencies */
function computeReturnedRate(completedRows, dependencies, history = qualityHistory(completedRows, dependencies)) {
  const denominator = completedRows.length;
  const numerator = history.confirmed.length;
  const unavailableCount = dependencies.inputFormat === 'snapshot' ? 0 : history.missing.length;
  const reason = denominator ? history.reason : 'no-deliveries';
  if (reason && unavailableCount && unavailableCount < denominator) return partialQualityRate(numerator, denominator, unavailableCount, reason);
  if (reason) return { numerator: null, denominator, percent: null, unavailableCount, reason };
  return { numerator, denominator, percent: 100 * numerator / denominator, unavailableCount, reason: null };
}

// A bug can arrive in the window but deliver later, or deliver here after arriving earlier.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window @param {typeof isBug} bugPredicate */
function qualityIntake(rows, window, bugPredicate) {
  const bugs = [];
  const missing = [];
  const undated = [];
  let total = 0;
  for (const row of rows) {
    const typed = !!row.type?.trim();
    if (!row.created || !Number.isFinite(+row.created)) {
      if (!typed || bugPredicate(row)) undated.push(row);
      continue;
    }
    if (!qualityDateInWindow(+row.created, window)) continue;
    total++;
    if (!typed) missing.push(row);
    else if (bugPredicate(row)) bugs.push(row);
  }
  return { bugs, missing, undated, total };
}

/** @param {readonly NormalizedIssue[]} rows @param {number} deliveredCount @param {ForecastDateWindow} window @param {typeof isBug} bugPredicate */
function computeBugRate(rows, deliveredCount, window, bugPredicate, intake = qualityIntake(rows, window, bugPredicate)) {
  const denominator = deliveredCount;
  const numerator = intake.bugs.length;
  const missing = intake.missing.length;
  const reason = !denominator ? 'no-deliveries' : intake.undated.some(row => !row.type?.trim()) ? 'unknown-type'
    : intake.undated.length ? 'missing-bug-created'
    : missing && missing === intake.total ? 'unknown-type' : null;
  if (reason) return { numerator: null, denominator, percent: null, reason };
  if (missing) return partialQualityRate(numerator, denominator, missing, 'unknown-type');
  return { numerator, denominator, percent: 100 * numerator / denominator, reason: null };
}

/**
 * @typedef {QualityFigureDependencies & {coverage?: {firstMs: number, cutoffMs: number}, members?: readonly GithubEngineeringMember[], keylessBugs?: readonly NormalizedIssue[]}} QualityDependencies
 * @typedef {{opened: NormalizedIssue[], closed: NormalizedIssue[], otherExits: NormalizedIssue[]}} QualityEvents
 * @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window @param {QualityDependencies} dependencies
 */
function qualityBugFlow(rows, window, dependencies) {
  const { bugPredicate, isCompleted: completed, isCancelled: cancelled, completionDateOf, categoryOf, keylessBugs = [] } = dependencies;
  const bugs = rows.filter(bugPredicate);
  const { firstMs, cutoffMs } = dependencies.coverage || {
    firstMs: window.from ? +window.from : earliestDateMs(bugs, row => row.created),
    cutoffMs: window.to ? +window.to + 1 : Infinity,
  };
  /** @returns {QualityEvents} */
  const events = () => ({ opened: [], closed: [], otherExits: [] });
  const totals = events();
  /** @type {Map<number, QualityEvents>} */
  const buckets = new Map();
  /** @param {NormalizedIssue} row @param {number} ms @param {keyof QualityEvents} kind */
  const record = (row, ms, kind) => {
    if (!(ms >= firstMs && ms < cutoffMs)) return;
    const key = +bucketDate(new Date(ms), 'week');
    const bucket = buckets.get(key) || events();
    bucket[kind].push(row);
    buckets.set(key, bucket);
    totals[kind].push(row);
  };
  let opening = 0;
  let undated = 0;
  let ambiguous = 0;
  let unsafeOpening = 0;
  /** @type {Map<string, number>} */
  const keyCounts = new Map();
  for (const row of bugs) {
    const key = (row.key || '').trim();
    keyCounts.set(key, (keyCounts.get(key) || 0) + 1);
  }
  // A blank-key row outside the items is unidentified too, and joins nothing else here.
  const unidentified = new Set([...bugs.filter(row => {
    const key = (row.key || '').trim();
    return !key || /** @type {number} */ (keyCounts.get(key)) > 1;
  }), ...keylessBugs]);
  for (const row of bugs) {
    const created = row.created?.getTime() ?? NaN;
    const delivered = completed(row);
    const abandoned = cancelled(row);
    const closed = delivered || abandoned || (row.github && row.github.state !== 'OPEN');
    const exit = abandoned
      ? row.transitions?.find(t => categoryOf(t.to) === 'abandoned' && categoryOf(t.from) !== 'abandoned')?.at ?? row.resolved?.getTime()
      : delivered ? completionDateOf(row)?.getTime() : closed ? row.resolved?.getTime() : Infinity;
    record(row, created, 'opened');
    if (closed && exit != null) record(row, exit, delivered ? 'closed' : 'otherExits');
    if (created >= cutoffMs && (exit ?? Infinity) >= cutoffMs) continue;
    if (!Number.isFinite(created) || exit == null || (closed && !Number.isFinite(exit))) undated++;
    else if (exit < created || row.flow?.reopened || row.github?.stateReason === 'REOPENED' ||
        row.transitions?.some(t => categoryOf(t.from) === 'abandoned' && categoryOf(t.to) !== 'abandoned')) ambiguous++;
    else {
      if (created < firstMs && exit >= firstMs) opening++;
      continue;
    }
    // Only unsafe rows reach here: count those not in `opened` that may have been open at firstMs.
    const reversed = exit != null && exit < created;
    // exit is a reopened bug's first exit, so a new finish at or after firstMs means it may have been open then.
    const finished = (/** @type {unknown} */ category) => category === 'done' || category === 'abandoned';
    const finishedBefore = exit != null && exit < firstMs &&
      !row.transitions?.some(t => t.at >= firstMs && !finished(categoryOf(t.from)) && finished(categoryOf(t.to)));
    if (reversed ? !(created >= firstMs && created < cutoffMs) : !(created >= firstMs || finishedBefore)) unsafeOpening++;
  }

  const safe = !undated && !ambiguous && !unidentified.size;
  const keys = Number.isFinite(firstMs) && Number.isFinite(cutoffMs) && firstMs < cutoffMs
    ? [+bucketDate(new Date(firstMs), 'week'), +bucketDate(new Date(cutoffMs - 1), 'week')] : [];
  const axis = gapFilledPeriodAxis(keys, 'week', true);
  const coverage = periodCoverage(axis.map(date => ({ date })), 'week', firstMs, cutoffMs);
  // Fold the omitted prefix too, so the first visible balance and full-window peaks include it.
  let stock = opening;
  let peak = stock;
  let peakClosed = 0;
  /** @param {QualityEvents} bucket */
  const advance = bucket => {
    stock += bucket.opened.length - bucket.closed.length - bucket.otherExits.length;
    peak = Math.max(peak, stock);
    peakClosed = Math.max(peakClosed, bucket.closed.length);
  };
  for (const key of [...buckets.keys()].sort((a, b) => a - b)) {
    if (axis.length && key >= +axis[0]) break;
    advance(/** @type {QualityEvents} */ (buckets.get(key)));
  }
  const weeks = axis.map((date, i) => {
    const bucket = buckets.get(+date) || events();
    const openingStock = safe ? stock : null;
    advance(bucket);
    return { date, ...coverage[i], ...bucket, openingStock, closingStock: safe ? stock : null };
  });
  const start = firstCoveredDayMs(firstMs, firstMs);
  const end = +startOfDay(cutoffMs);
  const days = keys.length ? coveredDayCount(start, end) : 0;
  const fullDayClosures = totals.closed.filter(row => {
    const ms = +/** @type {Date} */ (completionDateOf(row));
    return ms >= start && ms < end;
  });
  return { ...totals, weeks, dropped: axis.dropped || 0, undated, ambiguous, unidentified, keylessBugs, openingRows: opening, unsafeOpeningRows: unsafeOpening, bugCount: bugs.length,
    untyped: rows.filter(row => !row.type?.trim()).length, openingStock: safe ? opening : null,
    closingStock: safe ? stock : null, peak: safe ? peak : null, peakClosed, days,
    pace: days >= 7 ? 7 * fullDayClosures.length / days : null };
}

// Every pull-request signal needs the selection's closing-reference inventory whole:
// the first gap, or null.
/** @param {readonly NormalizedIssue[]} rows */
function qualityInventoryReason(rows) {
  if (!rows.length) return 'no-selected-issues';
  for (const row of rows) {
    if (!row.github) return 'no-github-source';
    if (row.github.closingPrsUnreadable) return 'unreadable-inventory';
    if (row.github.closingPrsCapped) return 'capped-inventory';
    if (!Array.isArray(row.github.closingPrReviews)) return 'legacy-inventory';
  }
  return null;
}

// Each distinct merged closing pull request of the rows that `keep` admits, once,
// however many linked issues it closes.
/** @param {readonly NormalizedIssue[]} rows @param {(record: QualityMergedRecord) => unknown} keep @returns {QualityMergedRecord[]} */
function qualityMergedRecords(rows, keep) {
  const seen = new Set();
  const records = [];
  // Live and restored quality metadata is validated in 00; normalization preserves an opaque object.
  // Callers establish inventory presence before this local projection.
  for (const row of /** @type {readonly QualityInventoryIssue[]} */ (rows)) {
    for (const rawRecord of row.github.closingPrReviews) {
      if (rawRecord.mergedAt == null) continue;
      const record = /** @type {QualityMergedRecord} */ (rawRecord);
      if (!keep(record) || seen.has(record.id)) continue;
      seen.add(record.id);
      records.push(record);
    }
  }
  return records;
}

/** @param {ForecastDateWindow} window @returns {(record: GithubRevertRecord|QualityMergedRecord) => boolean} */
const qualityMergedInWindow = window => record => qualityDateInWindow(+new Date(record.mergedAt), window);

// Review evidence is dated by each merged pull request, independently of the
// linked issue's delivery. A partial reference inventory cannot yield a list.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window @param {readonly GithubEngineeringMember[]} members */
function qualityReviewRows(rows, window, members = []) {
  const reason = qualityInventoryReason(rows);
  const entries = reason ? [] : qualityMergedRecords(rows, qualityMergedInWindow(window));
  const evidence = entries.map(record => qualityReviewRounds(record, members));
  const rounds = evidence.flatMap(result => result.source === 'github' || (result.source === 'line' && result.unit === 'rounds')
    ? [result.rounds] : []);
  const [median, p85] = rounds.length ? percentiles(rounds, [50, 85]) : [null, null];
  return { entries, evidence, rounds, median, p85, reason: reason || (entries.length ? null : 'no-merged-pull-requests') };
}

/**
 * @typedef {{source: 'line', unit: 'passes'|'rounds', rounds: number}
 *   |{source: 'github', rounds: number, reviewed: boolean, lineIgnored: boolean}
 *   |{source: null, gap: 'invalid-line'|'other-repository'|'not-read'|'beyond-read'|'not-in-read'|'rounds-not-read'
 *     |'reviews-capped'|'author-unknown'}
 *   |{source: null, gap: 'reviews-unavailable', repository: string, reason: 'access'|'read-failed'|'request-cap'|'budget', reset: string|null}} QualityReviewRounds
 */

// One merged pull request's review rounds and where they came from. A six- or nine-field review line records reviewer passes
// and the open line `rounds=<n>` send-backs; either wins over GitHub reviews. Without one, the count is the review
// read's for the pull request with the record's id in the record's own repository; else the gap says why there is none,
// and an invalid line replaces every gap with its own. `members` are the repositories whose reviews
// the load reads: a repository load's, or the ones a Project's items live in.
/** @param {GithubReviewRecord} record @param {readonly GithubEngineeringMember[]} members @returns {QualityReviewRounds} */
function qualityReviewRounds(record, members) {
  const { review } = record;
  if (review.kind === 'recorded' || review.kind === 'line') return { source: 'line', unit: review.kind === 'recorded' ? 'passes' : 'rounds', rounds: review.rounds };
  const name = record.repository.toLowerCase();
  const member = members.find(entry => entry.nameWithOwner.toLowerCase() === name);
  const read = member?.engineeringFlow?.reviews;
  const pull = read?.status === 'read' ? read.pullRequests.find(entry => entry.id === record.id) : undefined;
  const lineIgnored = review.kind === 'invalid';
  if (pull?.reviewRounds?.kind === 'counted') {
    return { source: 'github', rounds: pull.reviewRounds.rounds, reviewed: pull.firstResponseAt !== null, lineIgnored };
  }
  if (lineIgnored) return { source: null, gap: 'invalid-line' };
  if (pull) return { source: null, gap: pull.reviewRounds ? pull.reviewRounds.reason : 'rounds-not-read' };
  if (!member) return { source: null, gap: 'other-repository' };
  if (!member.engineeringFlow) return { source: null, gap: 'not-read' };
  const { reviews } = member.engineeringFlow;
  if (reviews.status === 'unavailable') {
    return { source: null, gap: 'reviews-unavailable', repository: member.nameWithOwner, reason: reviews.reason, reset: reviews.reset };
  }
  return { source: null, gap: reviews.capped ? 'beyond-read' : 'not-in-read' };
}

// A revert counts in the window of its own merge, so it can name a pull request merged
// long before that window. Each revert counts once however many pull requests it names;
// there is no rate. A refused or capped reference list on a selected merged pull request
// makes the count unavailable.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window */
function qualityRevertRows(rows, window) {
  const inventory = qualityInventoryReason(rows);
  if (inventory) return { targets: [], reason: inventory };
  // The inventory gate and 00 validation establish the review list; the presence gate below retains legacy evidence.
  if ((/** @type {readonly QualityInventoryIssue[]} */ (rows)).some(row => row.github.closingPrReviews.some(record => !Object.hasOwn(record, 'reverts')))) return { targets: [], reason: 'legacy-reverts' };
  const merged = qualityMergedRecords(rows, () => true);
  if (merged.some(record => record.reverts === null)) return { targets: [], reason: 'unreadable-reverts' };
  if (merged.some(record => record.revertsCapped)) return { targets: [], reason: 'capped-reverts' };
  const inWindow = qualityMergedInWindow(window);
  const counted = new Set();
  const targets = [];
  for (const record of merged) {
    // Presence and null gates above establish the validated revert list.
    const reverts = /** @type {GithubRevertRecord[]} */ (record.reverts).filter(inWindow);
    if (!reverts.length) continue;
    reverts.forEach(revert => counted.add(revert.id));
    targets.push({ record, reverts });
  }
  return { targets, count: counted.size, merged: merged.length, reason: null };
}

// Assess known merged reviews independently of issue-inventory completeness.
/** @param {readonly QualityMergedRecord[]} records @param {QualityCiPermissions} ciPermissions */
function qualityCiPermissionAssessment(records, ciPermissions) {
  if (!records.length) return { reason: null, entries: [] };
  if (ciPermissions.unreadable) return { entries: [], reason: 'unreadable-checks-permission' };
  const statusesMissing = ciPermissions.statusesMissing;
  if (!Array.isArray(statusesMissing)) return { entries: [], reason: 'legacy-ci' };
  /** @param {QualityMergedRecord} record */
  const ownerOf = record => record.repository.split('/')[0].toLowerCase();
  const owners = new Set(records.map(ownerOf));
  // A readable statuses list is the validated list form, not the unreadable variant.
  const permissions = /** @type {Extract<QualityCiPermissions, {checksMissing: readonly string[]}>} */ (ciPermissions);
  const logins = permissions.checksMissing.filter(login => owners.has(login.toLowerCase()));
  if (logins.length) return { entries: [], reason: 'checks-permission', logins };
  const statusLogins = (/** @type {readonly string[]} */ (statusesMissing)).filter(login => owners.has(login.toLowerCase()));
  if (statusLogins.length) return { entries: [], reason: 'statuses-permission', logins: statusLogins };
  const actionsMissing = new Set(permissions.actionsMissing.map(login => login.toLowerCase()));
  const entries = records.map(record => ({ record, actionsMissing: actionsMissing.has(ownerOf(record)) }));
  return { reason: null, entries };
}

// CI failures before green over the pull requests merged in the window: a counted pull
// request with a failed commit fails, whether or not it passed later. One with no check
// run concluded while ready for review, or with check runs still running, is excluded
// and disclosed; any other missing verdict (unreadable, capped, force-pushed beyond the
// read, budget spent, none read, or still reading) blocks the rate while every row keeps its reason.
// A verdict is withheld for an account without Checks read or without Commit statuses read,
// so that names the account instead; a permission list saved before commit statuses were read
// cannot say which accounts withhold them, so it asks for a reload. Logins are case-insensitive.
/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window @param {QualityCiPermissions|null|undefined} ciPermissions @param {string|null|undefined} ciBudgetReset */
function qualityCiRows(rows, window, ciPermissions, ciBudgetReset) {
  const unavailable = { cleanPercent: null, failedHeads: null };
  const inventory = qualityInventoryReason(rows);
  if (inventory) return { ...unavailable, entries: [], reason: inventory };
  // The inventory gate and 00 validation establish the review list; CI may still be absent on legacy records.
  if ((/** @type {readonly QualityInventoryIssue[]} */ (rows)).some(row => row.github.closingPrReviews.some(record => !Object.hasOwn(record, 'ci')))) return { ...unavailable, entries: [], reason: 'legacy-ci' };
  const selected = qualityMergedRecords(rows, qualityMergedInWindow(window));
  if (!selected.length) return { ...unavailable, entries: [], reason: 'no-merged-pull-requests' };
  const records = selected.filter(record => record.ci?.kind !== 'outsidewindow');
  if (!records.length) return { ...unavailable, entries: [], reason: 'outside-window' };
  // 00 validates source permissions alongside non-legacy CI evidence before live or restored rows enter here.
  const permissionAssessment = qualityCiPermissionAssessment(records, /** @type {QualityCiPermissions} */ (ciPermissions));
  if (permissionAssessment.reason) return { ...unavailable, ...permissionAssessment };
  const { entries } = permissionAssessment;
  let numerator = 0;
  let failedHeads = 0;
  let denominator = 0;
  let noChecks = 0;
  let incomplete = 0;
  let budget = 0;
  let unread = 0;
  let notRead = 0;
  for (const { record } of entries) {
    const verdict = record.ci;
    const kind = verdict?.kind;
    if (verdict?.kind === 'counted') {
      denominator++;
      failedHeads += verdict.failedHeads;
      if (verdict.failedHeads >= 1) numerator++;
    } else if (kind === 'nochecks') noChecks++;
    else if (kind === 'incomplete') incomplete++;
    else if (kind === 'notread') notRead++;
    else {
      unread++;
      if (kind === 'budgetexhausted') budget++;
    }
  }
  const reason = notRead ? 'ci-not-read'
    : unread > budget ? 'unreadable-heads'
      : budget ? 'budget-exhausted'
        : !denominator ? (incomplete ? 'incomplete-checks' : 'no-check-runs')
          : null;
  return {
    entries, reason, numerator, denominator, percent: reason ? null : 100 * numerator / denominator,
    cleanPercent: reason ? null : 100 * (denominator - numerator) / denominator,
    failedHeads: reason ? null : failedHeads,
    noChecks, incomplete, unread, notRead, budgetReset: budget ? ciBudgetReset : null,
    fallback: entries.some(entry => entry.actionsMissing && entry.record.ci?.kind === 'counted'),
  };
}

/** @param {readonly NormalizedIssue[]} rows @param {ForecastDateWindow} window @param {QualityDependencies} dependencies */
function computeQualityFigures(rows, window, dependencies) {
  const context = qualityDeliveryContext(rows, window, dependencies);
  const intake = qualityIntake(rows, window, dependencies.bugPredicate);
  const history = qualityHistory(context.completed, dependencies);
  const flow = qualityBugFlow(rows, window, dependencies);
  let result = null;
  let bugRate = null;
  if (!(context.missingCompletionCount || context.missingCreatedCount)) {
    result = computeReturnedRate(context.completed, dependencies, history);
    bugRate = computeBugRate(rows, context.completed.length, window, dependencies.bugPredicate, intake);
  }
  const reviews = qualityReviewRows(rows, window, dependencies.members);
  const reverts = qualityRevertRows(rows, window);
  const ci = qualityCiRows(rows, window, dependencies.ciPermissions, dependencies.ciBudgetReset);
  return { context, result, bugRate, reviews, reverts, ci, intake, history, flow };
}

// Human label for a completion rule, matching the "What counts as delivered" picker.
/** @param {unknown} rule */
function completionRuleLabel(rule) {
  return (/** @type {Record<string, string>} */ ({
    resolutionDone: 'Resolution = Done',
    statusCategory: 'Status Category = Done',
    resolution: 'Resolution is set',
    both: 'Status Category = Done AND Resolution set',
  }))[/** @type {string} */ (rule)] || rule;
}

// Diagnostic for an EMPTY completed cohort. The generic "no completed items in the
// filter / date window" message blames the filter — but the common real cause is the
// "what counts as delivered" rule excluding items that ARE Done by status category
// (e.g. a board that leaves Resolution blank or non-"Done"). When that's the case,
// return a message that names the count and points to the picker; otherwise return
// null so the caller falls back to its generic message. Honours the chart's own row
// set (per-chart windows pass their narrowed rows). Returns null under the
// statusCategory rule (already the most inclusive Done definition).
/** @param {readonly NormalizedIssue[]} [rows] */
function emptyCohortDiagnostic(rows = state.filtered) {
  const r = rows || state.filtered;
  if (getCompleted(r).length > 0) return null;          // cohort isn't actually empty
  if (state.completionRule === 'statusCategory') return null;
  // A GitHub Project's delivery never consults the "What counts as delivered" picker, so this
  // advice could not act on that dataset. Gated on state.githubProject, the dataset-level
  // discriminator, NOT on the row's own source metadata: this is not a row's metric identity,
  // it is a sentence about a dataset-level setting.
  if (state.githubProject) return null;
  const n = r.filter(x =>
    !isCancelled(x) &&
    effectiveStatusCategory(x) === 'done' && x.created && getCompletionDate(x)
  ).length;
  if (n === 0) return null;                              // genuinely empty — it IS the filter/date
  return `${n} item${n === 1 ? ' is' : 's are'} in a Done status category but excluded by the current ` +
         `"delivered = ${completionRuleLabel(state.completionRule)}" rule — change "What counts as delivered" ` +
         `in Filters & Settings to include them.`;
}

// The shared "nothing completed" message. emptyCohortMessage swaps its second
// sentence for the delivered-rule diagnostic when that rule emptied the cohort.
const NO_COMPLETED_ITEMS_MESSAGE = {
  lead: 'No completed items in this view.',
  rest: 'Nothing was completed inside the current filters and date window. Widen the date window or the filters.',
};
/** @param {readonly NormalizedIssue[]} [rows] */
function emptyCohortMessage(rows) {
  const diagnostic = emptyCohortDiagnostic(rows);
  return diagnostic ? { lead: NO_COMPLETED_ITEMS_MESSAGE.lead, rest: diagnostic } : NO_COMPLETED_ITEMS_MESSAGE;
}

// Lead Time's empty message. A delivered item with no usable Lead Time (a missing
// Created or completion date, or a completion date earlier than Created) is still
// delivered, and no wider window repairs its dates, so that cause is named instead.
/** @param {readonly NormalizedIssue[]} rows */
function leadTimeEmptyMessage(rows) {
  const unusable = rows.filter(r => isCompleted(r) && r.leadTime == null).length;
  if (unusable === 0) return emptyCohortMessage(rows);
  const cause = unusable === 1
    ? '1 completed item has no usable Lead Time: its Created or completion date is missing, or its completion date is earlier than its Created date.'
    : `${unusable} completed items have no usable Lead Time: a Created or completion date is missing, or a completion date is earlier than its Created date.`;
  return { lead: 'No Lead Time to chart in this view.', rest: `${cause} Check those dates in the source, then reload the data.` };
}

// Above the availability gate but below this share, the Cycle Time card still
// renders, but its percentiles come from a minority of completed items (the
// excluded ones — epics/stories tracked via sub-tasks — may be non-random), so it
// prepends a low-coverage caveat to the footnote (cycleCoverageCaveat). Makes the honesty model symmetric across the 30% gate.
const CYCLE_LOW_COVERAGE_CAVEAT = 0.6;
// Below this share of completed items carrying a Resolved date, the missing-data
// banner discloses the Status-Category-Changed fallback (snapshot-only — see Condition 2's gate).
const RESOLVED_HYGIENE_THRESHOLD = 0.5;
// The one wording for a time in status that is not a real duration (timeInStatusDefect):
// the reason, then the whole disclosure with its count and next action. Shared by every
// surface that leaves a figure out for it, so no two can state the same defect differently.
// Pure (no DOM / state).
/** @param {TimeInStatusDefect} defect @param {string} where */
function timeInStatusDefectWhy(defect, where) {
  const pastDates = `more than ${plural(TIME_IN_STATUS_DATE_ALLOWANCE_DAYS, 'day')} longer than the item has existed by its own dates`;
  return {
    unreadable: `unreadable time-in-status data (a time recorded in ${where} is longer than ${TIME_IN_STATUS_CEILING_YEARS} years, the longest Flowgauge accepts for one status, or too large to read)`,
    negative: `inconsistent time-in-status data (a time recorded in ${where} is negative)`,
    contradictory: `inconsistent time-in-status data (a time recorded in ${where} is ${pastDates}; the recorded status time and the item's dates do not agree as read from this export)`,
    contradictoryTotal: `inconsistent time-in-status data (the item's recorded status times, added together, are ${pastDates}; the recorded status times and the item's dates do not agree as read from this export)`,
  }[defect];
}
// The next action for a defect. A time that conflicts with the item's dates may come from a wrong
// date as well as a wrong time, so that kind sends the reader to the dates and the status history
// before exporting again.
/** @param {TimeInStatusDefect} defect */
function timeInStatusDefectNextAction(defect) {
  return defect === 'unreadable' || defect === 'negative'
    ? 'Export the CSV from Jira again.'
    : 'Check the dates and status history in Jira, then export again.';
}
/** @param {string} lead @param {TimeInStatusDefect} defect @param {string} where @param {string} figure */
function timeInStatusDefectNote(lead, defect, where, figure) {
  return `${lead}: ${timeInStatusDefectWhy(defect, where)}, so ${figure} can't be computed. ${timeInStatusDefectNextAction(defect)}`;
}
// The inconsistent-record sentence: one source for every surface that leaves an item out for it, stating
// the rounding allowance the check applies and the figure that surface cannot compute for the item.
/** @param {number} count @param {number} total @param {string} figure */
function inconsistentRecordNote(count, total, figure) {
  return `${count} of ${total} excluded: inconsistent time-in-status data (recorded status time exceeds the elapsed calendar time by more than ${plural(TIME_IN_STATUS_ROUNDING_ALLOWANCE_MINUTES, 'minute')}), so ${figure} can't be computed reliably. Check the item's dates and status history in Jira. For such items, try the desktop app's status-transition import, which calculates times from recorded status changes.`;
}
// One sentence per defect for the rows listed at calendar age because their To Do time in
// status is not a real duration; [] when none are.
/** @param {readonly NormalizedIssue[]} rows */
function calendarAgeDefectNotes(rows) {
  return TIME_IN_STATUS_DEFECTS
    .map(defect => ({ defect, n: rows.filter(r => timeInStatusDefect(r, 'todo') === defect).length }))
    .filter(x => x.n > 0)
    .map(x => timeInStatusDefectNote(`${plural(x.n, 'item')} show${x.n === 1 ? 's' : ''} calendar age since created`, x.defect, 'a To Do status', 'Work Item Age'));
}

// ─── KPI-TILE TRENDS ───────────────────────────────────────────────────
// Period-over-period movement for the single-value tiles (Cycle / Wait / Flow
// Efficiency / WIP), the generalisation of computeAbandonedSignals to any
// per-period statistic.
//
// WIP is a STOCK, not a per-completion flow, so it does NOT
// bucket by completion date like the others — it has its own adapter
// (buildWipLevelBuckets, below) that reconstructs the in-flight LEVEL per period
// from each item's active|wait occupancy timeline (row.flow.intervals). It applies
// isWIP's active|wait CATEGORY rule over the FULL timeline — so, like the CFD's
// in-flight band, every flowed row contributes its HISTORICAL occupancy (incl. items
// since completed or abandoned, which genuinely occupied a column back then); that's
// correct level accounting, distinct from isWIP's present-moment row eligibility. It
// is NOT the CFD's created−done band (which counts To-Do backlog).
// TRANSITION/API-ONLY. A [CHART] snapshot cannot place fresh WIP: currently-WIP items
// are the ones that have not yet accumulated Time in Status data, while
// since-completed items do carry it, so a snapshot estimate undercounts recent WIP and
// would manufacture a false "WIP falling" signal. No coverage gate fixes a directional
// bias, so the WIP trend needs transitions; the WIP HEADLINE still works on every format.
// Two halves, deliberately split so the MATH is pure and
// pinnable in isolation (like computeAbandonedSignals):
//   buildKpiTrendBuckets  — IMPURE grid adapter: reads state, projects a cohort
//       onto a period grid (the headline trends hand it a daily one).
//   computeKpiTrend       — PURE: pools windows, takes one statistic per side,
//       derives direction + sentiment. No DOM, no `state`.
// Trends POOL each window (the last N complete days vs the N days before) and take one
// statistic per pool: a single day's median over 2–3 items whipsaws on one slow ticket.

// Project a [{row, value}] series onto the SAME period grid throughput uses, so
// every tile's trend shares one axis. `statKind`:
//   'median' → bucket.values = [raw per-item values]   (Cycle, Wait)
//   'p85'    → bucket.values = [raw per-item values]   (Lead/Cycle trend arrow —
//              same pooled-values shape as 'median', just a different percentile
//              taken in computeKpiTrend, so no adapter branch is needed here)
//   'ratio'  → bucket.{activeMs,cycleMs,n}              (Flow Efficiency)
// Reuses throughputBuckets / lastBucketIsPartial / bucketDate / getCompletionDate
// / getActiveTime / getCycleTime — reimplements no bucketing. Returns {buckets,
// partial}; `partial` flags whether the trailing bucket's period runs past the
// dataset's coverage (the export ended mid-period) so the math can drop it.
/**
 * @overload
 * @param {readonly MetricSample[]} series
 * @param {TrendBucketOptions & {statKind?: 'median'|'p85'}} [options]
 * @returns {{buckets: ValueTrendBucket[], partial: boolean}}
 */
/**
 * @overload
 * @param {readonly RatioTrendSample[]} series
 * @param {TrendBucketOptions & {statKind: 'ratio'}} options
 * @returns {{buckets: RatioTrendBucket[], partial: boolean}}
 */
/** @param {readonly (MetricSample|RatioTrendSample)[]} series @param {TrendBucketOptions & {statKind?: 'median'|'p85'|'ratio'}} [options]
 * @returns {{buckets: (ValueTrendBucket|RatioTrendBucket)[], partial: boolean}} */
function buildKpiTrendBuckets(series, { statKind = 'median', grid: gridArg, period = state.throughputPeriod, cutoffMs } = {}) {
  // renderKPIs computes this extend-to-coverage grid once and threads it in: the tile
  // and Cycle/Wait/FE trends share one axis, so the priciest build runs
  // once per refresh instead of per trend. `gridArg` is byte-identical to the self-built
  // grid — the same throughputBuckets(undefined,{extendToCoverage:true}) call on the same
  // period — so the default path stays unchanged for any caller that doesn't pass one.
  const grid = gridArg || throughputBuckets(undefined, { extendToCoverage: true, period, cutoffMs }); // [{date,count}]
  if (!grid || grid.length === 0) return { buckets: [], partial: false };
  const partial = lastBucketIsPartial(grid, period, cutoffMs);
  const pos = new Map();
  grid.forEach((g, i) => pos.set(g.date.getTime(), i));
  const buckets = grid.map(g => statKind === 'ratio'
    ? { date: g.date, activeMs: 0, cycleMs: 0, n: 0 }
    : { date: g.date, values: /** @type {number[]} */ ([]), n: 0 });
  series.forEach(s => {
    const cd = getCompletionDate(s.row);
    if (!cd) return;
    const i = pos.get(bucketDate(cd, period).getTime());
    if (i == null) return; // completion outside the grid (shouldn't happen — grid is built from completions)
    const bk = buckets[i];
    if (statKind === 'ratio') {
      // The adapter constructs duration buckets for this statistic.
      const bucket = /** @type {RatioTrendBucket} */ (bk);
      // Same skip rule as the global Flow Efficiency aggregate (renderKPIs).
      // renderKPIs enriches each ratio-series element with the per-item
      // active/cycle it already computed once (activeByIdx + cycleStatsForKpi.series), so
      // prefer the carried value and only recompute for a caller that doesn't enrich.
      // `'active' in s` distinguishes "carried (possibly null)" from "absent" — the two
      // 'median' callers never set these keys, so they're untouched. Byte-identical: the
      // carried values ARE getActiveTime(s.row) / getCycleTime(s.row).
      const active = 'active' in s ? s.active : getActiveTime(s.row);
      const cycle = 'cycle' in s ? s.cycle : getCycleTime(s.row);
      // The same skip rule as flowEfficiencyAggregate, through the same
      // flowEfficiencyActiveDays, so the FE sparkline/trend can't render a >100% bucket next to a
      // headline that excluded the same skewed row.
      if (active == null || cycle == null || cycle <= 0) return;
      const countedActive = flowEfficiencyActiveDays(active, cycle);
      if (countedActive == null) return;
      bucket.activeMs += countedActive * MS_PER_DAY;
      bucket.cycleMs += cycle * MS_PER_DAY;
      bk.n += 1;
    } else {
      // The non-ratio adapter branch constructs value buckets and accepts value samples.
      const bucket = /** @type {ValueTrendBucket} */ (bk);
      const sample = /** @type {MetricSample} */ (s);
      if (sample.value == null || sample.value < 0) return;
      bucket.values.push(sample.value);
      bk.n += 1;
    }
  });
  return { buckets, partial };
}

// The per-item active|wait IN-FLIGHT spans — the membership that backs the WIP
// LEVEL series, returned as [[startMs, endMs], …]. TRANSITION-ONLY: the EXACT
// active|wait intervals from row.flow (rework gaps and parked-back-to-To-Do
// excluded, untracked/null spans skipped — isWIP's active|wait CATEGORY rule, but
// over the full timeline, so a since-completed/abandoned row still contributes its
// historical occupancy here even though it is no longer current WIP). A snapshot row
// (no row.flow) returns [] (see buildWipLevelBuckets header for why a [CHART] estimate
// was rejected). Open WIP intervals were already capped at flow.asOf by the flow
// engine, so no live-now extension is needed here.
/** @param {NormalizedIssue} row @param {MetricWorkflowOptions} [options] @returns {[number, number][]} */
function wipInFlightSpans(row, { workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (!row.flow || !Array.isArray(row.flow.intervals)) return [];
  /** @type {[number, number][]} */
  const spans = [];
  for (const iv of row.flow.intervals) {
    if (iv.status == null) continue; // untracked span — excluded everywhere (matches the flow engine)
    const cat = ownStatusCategory(workflowConfig.statusCategoriesById, iv.status) || 'active';
    if (cat === 'active' || cat === 'wait') spans.push([iv.start, iv.end]);
  }
  return spans;
}

// Project the active|wait WIP LEVEL onto the SAME period grid the other trends use
// (so WIP aligns period-for-period with Throughput). For each period, the
// TIME-WEIGHTED average level = Σ(in-flight overlap) ÷ period length — a STOCK, so
// computeKpiTrend pools it with statKind 'level' (ratio-of-sums, not completion
// bucketing). Reads the GLOBAL filtered set (like the WIP headline and the other
// trends), never a per-chart window. Transition imports only (snapshot rows yield
// no spans); returns {buckets:[{date, wipMs, periodMs, n}], partial}.
/** @param {readonly ThroughputBucket[]} [gridArg] @param {TrendBucketOptions & MetricWorkflowOptions & {rows?: readonly NormalizedIssue[], inputFormat?: 'snapshot'|'transitions'}} [options] @returns {{buckets: LevelTrendBucket[], partial: boolean}} */
function buildWipLevelBuckets(gridArg, { rows = state.filtered, period = state.throughputPeriod, inputFormat = state.inputFormat, cutoffMs, workflowConfig = dashboardWorkflowConfig() } = {}) {
  if (inputFormat !== 'transitions') return { buckets: [], partial: false };
  // Accept the grid renderKPIs already built (byte-identical to self-building);
  // the transitions early-return above still runs first on the snapshot path.
  const grid = gridArg || throughputBuckets(undefined, { extendToCoverage: true, period, cutoffMs }); // [{date,count}]
  if (!grid || grid.length === 0) return { buckets: [], partial: false };
  const partial = lastBucketIsPartial(grid, period, cutoffMs);
  // Precompute each item's in-flight spans once, keeping only rows with occupancy.
  /** @type {[number, number][][]} */
  const rowSpans = [];
  rows.forEach(r => {
    const spans = wipInFlightSpans(r, { workflowConfig });
    if (spans.length) rowSpans.push(spans);
  });
  const buckets = grid.map(g => {
    const ps = g.date.getTime();
    const pe = periodEndMs(g.date, period);
    let wipMs = 0, n = 0;
    for (const spans of rowSpans) {
      let overlap = 0;
      for (const [s, e] of spans) {
        const ov = Math.min(e, pe) - Math.max(s, ps);
        if (ov > 0) overlap += ov;
      }
      if (overlap > 0) { wipMs += overlap; n += 1; }
    }
    return { date: g.date, wipMs, periodMs: pe - ps, n };
  });
  return { buckets, partial };
}

// THE pure trend computer. `buckets` come from an adapter above; `opts`:
//   statKind   'median' (Wait, pools raw item values) | 'p85' (Lead/Cycle tile
//              trend — same pooled-values input as 'median', percentile(x,85)
//              taken instead of the 50th, so the arrow tracks the SAME statistic
//              the tile headlines) | 'ratio' (Flow Efficiency, Σactive/Σcycle) |
//              'share' (a COUNT share, e.g.
//              failure-demand intake: each bucket holds {num, den, n} and the
//              window stat is Σnum/Σden·100 — same ratio-of-sums shape as 'ratio'
//              but over counts not durations) | 'level' (WIP, a STOCK: each bucket
//              holds {wipMs, periodMs} and the window stat is the time-weighted
//              average level ΣwipMs/ΣperiodMs — ratio-of-sums, NOT a mean of
//              per-bucket levels, so unequal/DST periods don't skew it)
//   goodWhenDown  true → falling is GOOD (Cycle/Wait); false → rising is good
//              (FE); null → NEUTRAL (WIP — a stock has no fixed good-direction, so
//              the arrow shows the move but the colour stays grey)
//   window     K periods per side (default 4)
//   minPoolN   min pooled items per side for the headline (median/ratio). IGNORED
//              for 'level' — a stock's evidence is period coverage, not item count,
//              so a drain-to-zero current window must not be gated away.
//   perBucketFloor  min n for a bucket to contribute a sparkline point (n/a for 'level')
//   flatTol    direction tolerance (|deltaPct| for 'pct', |delta| for 'pp'/'abs')
//   deltaMode  'pct' (relative, Cycle/Wait) | 'pp' (percentage points, FE) |
//              'abs' (raw count delta, WIP — no divide-by-zero suppression)
//   partial    drop the trailing partial period (export ended mid-period)
// Returns {direction, sentiment, delta, deltaPct, currStat, priorStat, currN,
// priorN, sparkBuckets, deltaMode, window, statKind, goodWhenDown} or null when
// below the gate (so the renderer mirrors throughput's recentDeltaPct==null branch
// and shows NO arrow rather than a fabricated one). DIRECTION is the raw sign;
// SENTIMENT is the improvement read — kept SEPARATE so a down-is-good metric never
// paints an improvement red (the single highest-risk bug in this feature).
// Throws if a bucket is missing a field whose absence would corrupt the trend to a
// silent NaN. FAIL-LOUD shape contract (stats do-not: never a silent NaN): a
// missing/mismatched required field slips past every null-gate (NaN <= 0 is false) and
// surfaces as a NaN delta — a spurious arrow. Asserts only the NaN-causing fields, not
// every field a branch reads: median/p85's `n` is omitted because its absence merely
// ghosts a sparkline point (a null), never a NaN headline. A no-op for an empty array or
// an unknown statKind (the latter falls through to computeKpiTrend's existing `else return null`).
/** @param {string} statKind @param {readonly TrendBucket[]} buckets */
function assertKpiBucketShape(statKind, buckets) {
  const needs =
    (statKind === 'median' || statKind === 'p85') ? ['values'] :
    statKind === 'ratio' ? ['activeMs', 'cycleMs', 'n'] :
    statKind === 'share' ? ['num', 'den', 'n'] :
    statKind === 'level' ? ['wipMs', 'periodMs', 'n'] :
    null;
  if (!needs) return;
  for (const bucket of buckets) {
    const x = /** @type {TrendBucket & Record<string, unknown>} */ (bucket);
    const ok = needs.every(f => f === 'values' ? Array.isArray(x.values) : Number.isFinite(x[f]));
    if (!ok) throw new Error(`computeKpiTrend: statKind '${statKind}' requires buckets shaped {${needs.join(', ')}}; got ${JSON.stringify(x)}`);
  }
}
/** @overload @param {readonly ValueTrendBucket[]} buckets @param {TrendOptions & {statKind?: 'median'|'p85'}} [opts] @returns {KpiTrend|null} */
/** @overload @param {readonly RatioTrendBucket[]} buckets @param {TrendOptions & {statKind: 'ratio'}} opts @returns {KpiTrend|null} */
/** @overload @param {readonly ShareTrendBucket[]} buckets @param {TrendOptions & {statKind: 'share'}} opts @returns {KpiTrend|null} */
/** @overload @param {readonly LevelTrendBucket[]} buckets @param {TrendOptions & {statKind: 'level'}} opts @returns {KpiTrend|null} */
/** @param {readonly TrendBucket[]} buckets @param {TrendOptions & {statKind?: string}} [opts] @returns {KpiTrend|null} */
function computeKpiTrend(buckets, opts = {}) {
  const {
    statKind = 'median', goodWhenDown = false, window = 4,
    minPoolN = 8, perBucketFloor = 1, flatTol = 0, deltaMode = 'pct', partial = false,
  } = opts;
  if (!buckets || buckets.length === 0) return null;
  // Drop the trailing PARTIAL period so the current window never includes an
  // export-edge low-count bucket.
  const b = partial ? buckets.slice(0, -1) : buckets;
  // Fail loud on a wrong-shape bucket instead of degrading to a NaN trend (see helper above).
  assertKpiBucketShape(statKind, b);
  if (b.length < 2 * window) return null;
  const curr = b.slice(b.length - window);
  const prior = b.slice(b.length - 2 * window, b.length - window);

  let currStat, priorStat, currN, priorN;
  if (statKind === 'median' || statKind === 'p85') {
    // The statistic and adapter shape are paired by the public overloads and runtime shape check.
    const current = /** @type {readonly ValueTrendBucket[]} */ (curr);
    const previous = /** @type {readonly ValueTrendBucket[]} */ (prior);
    // POOL the raw per-item values across each window, then ONE statistic per pool —
    // never a mean of the per-bucket statistics (which over-weights low-n buckets).
    // 'median' (Wait) takes the 50th; 'p85' (Lead/Cycle tiles) takes the 85th, so the
    // trend arrow tracks the SAME percentile the tile headlines instead of a different one.
    const cv = current.flatMap(x => x.values);
    const pv = previous.flatMap(x => x.values);
    currN = cv.length; priorN = pv.length;
    if (currN < minPoolN || priorN < minPoolN) return null; // ITEMS pooled, not buckets spanned
    const p = statKind === 'p85' ? 85 : 50;
    currStat = percentile(cv, p);
    priorStat = percentile(pv, p);
  } else if (statKind === 'ratio') {
    // The statistic and adapter shape are paired by the public overloads and runtime shape check.
    const current = /** @type {readonly RatioTrendBucket[]} */ (curr);
    const previous = /** @type {readonly RatioTrendBucket[]} */ (prior);
    // Ratio-of-sums per window (Σactive / Σcycle) — NOT a mean of per-bucket ratios.
    const sa = current.reduce((a, x) => a + x.activeMs, 0);
    const sc = current.reduce((a, x) => a + x.cycleMs, 0);
    const pa = previous.reduce((a, x) => a + x.activeMs, 0);
    const pc = previous.reduce((a, x) => a + x.cycleMs, 0);
    currN = current.reduce((a, x) => a + x.n, 0);
    priorN = previous.reduce((a, x) => a + x.n, 0);
    if (currN < minPoolN || priorN < minPoolN) return null;
    if (sc <= 0 || pc <= 0) return null;
    currStat = (sa / sc) * 100;
    priorStat = (pa / pc) * 100;
  } else if (statKind === 'share') {
    // The statistic and adapter shape are paired by the public overloads and runtime shape check.
    const current = /** @type {readonly ShareTrendBucket[]} */ (curr);
    const previous = /** @type {readonly ShareTrendBucket[]} */ (prior);
    // Count SHARE per window (Σnum / Σden · 100) — e.g. failure-demand intake share
    // (bugs created ÷ all created). Identical ratio-of-sums shape to 'ratio' above,
    // but over COUNT fields {num, den, n} instead of duration fields
    // {activeMs, cycleMs} — deliberately a SEPARATE branch so the FE 'ratio' path is
    // byte-untouched (stats tripwire). n is the per-bucket evidence count (intake),
    // distinct from den by contract: today's sole caller sets n===den, but a future
    // caller may set n≠den, so the sd/pd>0 check below is a real divide-by-zero guard
    // (mirrors 'ratio''s sc/pc guard) — NOT dead code despite n===den now.
    const sn = current.reduce((a, x) => a + x.num, 0);
    const sd = current.reduce((a, x) => a + x.den, 0);
    const pn = previous.reduce((a, x) => a + x.num, 0);
    const pd = previous.reduce((a, x) => a + x.den, 0);
    currN = current.reduce((a, x) => a + x.n, 0);
    priorN = previous.reduce((a, x) => a + x.n, 0);
    if (currN < minPoolN || priorN < minPoolN) return null;
    if (sd <= 0 || pd <= 0) return null;
    currStat = (sn / sd) * 100;
    priorStat = (pn / pd) * 100;
  } else if (statKind === 'level') {
    // The statistic and adapter shape are paired by the public overloads and runtime shape check.
    const current = /** @type {readonly LevelTrendBucket[]} */ (curr);
    const previous = /** @type {readonly LevelTrendBucket[]} */ (prior);
    // WIP stock: time-weighted average level per window = ΣwipMs / ΣperiodMs
    // (ratio-of-sums, so a short/DST period can't skew it). A STOCK's evidence is
    // PERIOD coverage, NOT pooled items — gating on item-periods (currN) would
    // SUPPRESS the single most actionable move, WIP draining to ~0 (currN→0 while the
    // prior window is healthy), misreading a flow stoppage as "no data". So the only
    // gates are the 2×window bucket floor (above) + period coverage; the both-zero
    // guard below handles a genuine no-WIP-at-all non-signal. (minPoolN is unused for
    // 'level' — see the opts doc.)
    const cw = current.reduce((a, x) => a + x.wipMs, 0);
    const cp = current.reduce((a, x) => a + x.periodMs, 0);
    const pw = previous.reduce((a, x) => a + x.wipMs, 0);
    const pp = previous.reduce((a, x) => a + x.periodMs, 0);
    currN = current.reduce((a, x) => a + x.n, 0);
    priorN = previous.reduce((a, x) => a + x.n, 0);
    if (cp <= 0 || pp <= 0) return null;
    currStat = cw / cp;
    priorStat = pw / pp;
    // No WIP on EITHER side → nothing to trend (a flat-at-zero line is a non-signal).
    if (currStat === 0 && priorStat === 0) return null;
  } else {
    return null; // unknown statKind
  }

  let delta, deltaPct;
  if (deltaMode === 'pp' || deltaMode === 'abs') {
    // Absolute delta (percentage points for FE, raw count for WIP). The relative %
    // is informational only; a zero prior leaves it null rather than suppressing —
    // the absolute move is still meaningful (FE 0pp→4pp, WIP 0→2 items).
    delta = currStat - priorStat;
    deltaPct = priorStat !== 0 ? (delta / priorStat) * 100 : null;
  } else { // pct (relative) — suppress rather than divide by zero
    if (priorStat === 0) return null;
    delta = currStat - priorStat;
    deltaPct = (delta / priorStat) * 100;
  }

  const mag = deltaMode === 'pct' ? Math.abs(/** @type {number} */ (deltaPct)) : Math.abs(delta);
  // A strictly-zero delta is always flat — guard it explicitly so flatTol===0
  // doesn't fall through `delta > 0` (false) to a spurious 'down'. For any
  // flatTol>0 a zero delta already satisfies `mag < flatTol`, so this is a no-op there.
  const direction = (mag < flatTol || delta === 0) ? 'flat' : (delta > 0 ? 'up' : 'down');
  /** @type {KpiTrend['sentiment']} */
  let sentiment;
  if (direction === 'flat') {
    sentiment = 'flat';
  } else if (goodWhenDown === null) {
    // A stock with no fixed good-direction (WIP): keep the arrow (raw direction)
    // but stay NEUTRAL grey — no value judgment. The dedicated WIP-creep read is
    // the cfd-dysfunction advisory, not a green/red verdict here.
    sentiment = 'neutral';
  } else {
    const rose = direction === 'up';
    sentiment = (goodWhenDown ? !rose : rose) ? 'improving' : 'regressing';
  }

  // Per-bucket statistic for the sparkline over the compared span (the 2 × window buckets
  // pooled above), null below the floor so the renderer ghosts it instead of plotting a lie.
  const sparkBuckets = [...prior, ...curr].map(x => {
    let stat;
    if (statKind === 'median' || statKind === 'p85') {
      const bucket = /** @type {ValueTrendBucket} */ (x);
      stat = bucket.n >= perBucketFloor ? percentile(bucket.values, statKind === 'p85' ? 85 : 50) : null;
    } else if (statKind === 'ratio') {
      const bucket = /** @type {RatioTrendBucket} */ (x);
      stat = (bucket.n >= perBucketFloor && bucket.cycleMs > 0) ? (bucket.activeMs / bucket.cycleMs) * 100 : null;
    } else if (statKind === 'share') {
      const bucket = /** @type {ShareTrendBucket} */ (x);
      stat = (bucket.n >= perBucketFloor && bucket.den > 0) ? (bucket.num / bucket.den) * 100 : null;
    } else {
      const bucket = /** @type {LevelTrendBucket} */ (x);
      stat = bucket.periodMs > 0 ? bucket.wipMs / bucket.periodMs : null; // 'level': the period's avg WIP, including real zero
    }
    return { date: x.date, stat, n: x.n };
  });

  return {
    direction, sentiment, delta, deltaPct, currStat, priorStat, currN, priorN,
    sparkBuckets, deltaMode, window, statKind, goodWhenDown,
  };
}
