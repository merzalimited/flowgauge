// ============================================================================
// ENGINEERING FLOW: review response time, change lead time and deployment frequency
// ============================================================================
// Pure functions over the pull request review and deployment evidence stored on each member of
// githubEngineeringMembers (engineeringFlow): a repository load's repositories, or the repositories
// a Project's items live in. They read no row, no work-item
// resolver and no `state`, so the evidence never feeds Lead Time, Cycle Time,
// throughput or Monte Carlo; the caller passes the date window (and, for review response, the read instant).

/**
 * @typedef {{days: number, at: number, key: string}} EngineeringSample
 * @typedef {{key: string, days: number}} EngineeringStock
 * @typedef {{key: string, reason: Exclude<GithubEngineeringPull['evidence'], 'read'>}} ReviewResponseNotTimed
 * @typedef {{repository: string, status: 'read', capped: boolean, oldestCreatedAt: string|null}
 *   |{repository: string, status: 'unavailable', reason: 'not-read'|'access'|'read-failed'|'request-cap'|'budget', reset: string|null}} ReviewResponseCoverage
 * @typedef {{key: string, reason: Exclude<GithubChangeMerge['trace'], 'traced'|'awaiting'>
 *   |'commits-capped'|'commits-unreadable'|'commits-not-read'|'commits-after-deployment'}} ChangeLeadNotTimed
 * @typedef {{repository: string, status: 'read', statusesCapped: number, deploymentsCapped: boolean, deploymentsOldestCreatedAt: string,
 *     pullsCapped: boolean, pullsOldestCreatedAt: string|null}
 *   |{repository: string, status: 'no-production', capped: boolean, deploymentsOldestCreatedAt: string|null,
 *     pullsCapped: boolean, pullsOldestCreatedAt: string|null}
 *   |{repository: string, status: 'unavailable', reason: 'not-read', reset: null}
 *   |{repository: string, status: 'unavailable', reason: 'permission'|'access'|'read-failed'|'request-cap'|'budget', reset: string|null,
 *     deploymentsMissing: string[]}} ChangeLeadCoverage
 * @typedef {{start: Date, count: number, partial: boolean, countedFromMs: number, countedToMs: number}} DeploymentFrequencyWeek
 * @typedef {{repository: string, status: 'read', weeks: DeploymentFrequencyWeek[], dropped: number, counted: number, statusesCapped: number,
 *     capped: boolean, deploymentsOldestCreatedAt: string, fromMs: number, toMs: number, outside: boolean}
 *   |{repository: string, status: 'no-production', capped: boolean, deploymentsOldestCreatedAt: string|null}
 *   |{repository: string, status: 'unavailable', reason: 'not-read', reset: null}
 *   |{repository: string, status: 'unavailable', reason: 'success-dates-missing', reset: null}
 *   |{repository: string, status: 'unavailable', reason: 'permission'|'access'|'read-failed'|'request-cap'|'budget', reset: string|null,
 *     deploymentsMissing: string[]}} DeploymentFrequencyCoverage
 */

// Classifies each stored pull request, in this order: evidence beyond the read is not
// timed; no ready instant is a draft; a first review before ready was a review while a
// draft; any other review is a timed sample (first review minus ready, dated by that
// review); an open pull request with no review is still waiting (a stock: the window
// does not apply, and its wait runs to readAtMs); a closed or merged one with no review
// is counted, dated by closure. Drafts, reviews-while-draft and not-timed are counts
// with no date, so the window never filters them. A member with no stored evidence
// (a load still reading it, or an older Snapshot) or an unavailable read contributes no record, only its coverage.
// A real 0-day response is a sample, never a gap. returnedToDraft counts the timed samples
// that went back to draft after ready: a sub-count of timed, not of total.
/** @param {readonly GithubEngineeringMember[]} members @param {ForecastDateWindow} window @param {number} readAtMs */
function reviewResponseRecords(members, window, readAtMs) {
  const /** @type {EngineeringSample[]} */ samples = [], /** @type {EngineeringStock[]} */ waiting = [],
    /** @type {ReviewResponseNotTimed[]} */ notTimed = [], /** @type {ReviewResponseCoverage[]} */ coverage = [];
  const counts = { total: 0, timed: 0, waiting: 0, closedNoResponse: 0, draft: 0, respondedWhileDraft: 0, notTimed: 0, returnedToDraft: 0 };
  for (const member of members) {
    const repository = member.nameWithOwner;
    const flow = member.engineeringFlow;
    if (!flow) {
      coverage.push({ repository, status: 'unavailable', reason: 'not-read', reset: null });
      continue;
    }
    const reviews = flow.reviews;
    if (reviews.status === 'unavailable') {
      coverage.push({ repository, status: 'unavailable', reason: reviews.reason, reset: reviews.reset });
      continue;
    }
    coverage.push({ repository, status: 'read', capped: reviews.capped, oldestCreatedAt: reviews.oldestCreatedAt });
    for (const pull of reviews.pullRequests) {
      const key = `${repository}#${pull.number}`;
      if (pull.evidence !== 'read') {
        notTimed.push({ key, reason: pull.evidence });
        counts.notTimed++;
      } else if (pull.readyAt === null) {
        counts.draft++;
      } else {
        const readyMs = Date.parse(pull.readyAt);
        if (pull.firstResponseAt !== null) {
          const at = Date.parse(pull.firstResponseAt);
          if (at < readyMs) counts.respondedWhileDraft++;
          else if (qualityDateInWindow(at, window)) {
            samples.push({ days: (at - readyMs) / MS_PER_DAY, at, key });
            counts.timed++;
            if (pull.returnedToDraft) counts.returnedToDraft++;
          }
        } else if (pull.state === 'OPEN') {
          waiting.push({ key, days: (readAtMs - readyMs) / MS_PER_DAY });
          counts.waiting++;
        } else if (qualityDateInWindow(Date.parse(pull.closedAt), window)) {
          counts.closedNoResponse++;
        }
      }
    }
  }
  waiting.sort((a, b) => b.days - a.days);
  counts.total = counts.timed + counts.waiting + counts.closedNoResponse + counts.draft + counts.respondedWhileDraft + counts.notTimed;
  return { samples, waiting, notTimed, counts, coverage };
}

// Change lead time: from a commit's committer date to the first successful production deployment
// of the pull request that carried it. Each commit is one sample, so a pull request of several commits
// gives several; the figure is a commit measure, not a pull request one. A commit dated after its
// deployment (a rebased or re-based change) is never a sample: it is counted in excludedCommits, never
// zeroed. A real 0-day commit at the deployment instant is a sample. Samples are dated by the deployment.
// A traced pull request filters by its deployment, any other by its merge; one awaiting a deployment is a
// stock the window ignores, aged from its merge to its member's read. A pull request that yields no sample
// is named in notTimed with its reason (untraced, outside the deployment history, statuses capped, commits
// capped, unreadable or not read, or every commit dated after the deployment), never given a substitute
// time. A member with no stored evidence (a load still reading it, or an older Snapshot) or an unavailable read contributes only its
// coverage; a repository with no production deployment times nothing, its merges still named, and keeps
// its history limits like a member with one. readAtMs is
// the latest read among the members whose evidence was read, or null when none was.
/** @param {readonly GithubEngineeringMember[]} members @param {ForecastDateWindow} window */
function changeLeadTimeRecords(members, window) {
  const /** @type {EngineeringSample[]} */ samples = [], /** @type {EngineeringStock[]} */ awaiting = [],
    /** @type {ChangeLeadNotTimed[]} */ notTimed = [], /** @type {ChangeLeadCoverage[]} */ coverage = [];
  const counts = { timed: 0, awaiting: 0, notTimed: 0, excludedCommits: 0 };
  /** @type {number|null} */
  let readAtMs = null;
  for (const member of members) {
    const repository = member.nameWithOwner;
    const changes = member.engineeringFlow?.changes;
    if (!changes) {
      coverage.push({ repository, status: 'unavailable', reason: 'not-read', reset: null });
      continue;
    }
    if (changes.status === 'unavailable') {
      coverage.push({ repository, status: 'unavailable', reason: changes.reason, reset: changes.reset, deploymentsMissing: changes.deploymentsMissing });
      continue;
    }
    const memberReadMs = Date.parse(changes.readAt);
    readAtMs = Math.max(readAtMs ?? memberReadMs, memberReadMs);
    const { deployments, pulls } = changes;
    coverage.push(deployments.production === 0
      ? { repository, status: 'no-production', capped: deployments.capped, deploymentsOldestCreatedAt: deployments.oldestCreatedAt,
        pullsCapped: pulls.capped, pullsOldestCreatedAt: pulls.oldestCreatedAt }
      : { repository, status: 'read', statusesCapped: deployments.statusesCapped, deploymentsCapped: deployments.capped,
        deploymentsOldestCreatedAt: /** @type {string} */ (deployments.oldestCreatedAt), pullsCapped: pulls.capped, pullsOldestCreatedAt: pulls.oldestCreatedAt });
    for (const merge of changes.merges) {
      const key = `${repository}#${merge.number}`;
      const mergedMs = Date.parse(merge.mergedAt);
      if (merge.trace === 'awaiting') {
        awaiting.push({ key, days: (memberReadMs - mergedMs) / MS_PER_DAY });
        counts.awaiting++;
      } else if (merge.trace !== 'traced') {
        if (qualityDateInWindow(mergedMs, window)) notTimed.push({ key, reason: merge.trace });
      } else {
        const deployedMs = Date.parse(merge.deployedAt);
        if (!qualityDateInWindow(deployedMs, window)) continue;
        if (merge.commits !== 'read') {
          notTimed.push({ key, reason: /** @type {'commits-capped'|'commits-unreadable'|'commits-not-read'} */ (`commits-${merge.commits}`) });
          continue;
        }
        let timed = 0;
        for (const committedAt of merge.committedAt) {
          const days = (deployedMs - Date.parse(committedAt)) / MS_PER_DAY;
          if (days < 0) counts.excludedCommits++;
          else {
            samples.push({ days, at: deployedMs, key });
            timed++;
          }
        }
        counts.timed += timed;
        if (timed === 0) notTimed.push({ key, reason: 'commits-after-deployment' });
      }
    }
  }
  awaiting.sort((a, b) => b.days - a.days);
  counts.notTimed = notTimed.length;
  return { samples, awaiting, notTimed, counts, coverage, readAtMs };
}

// Deployment frequency: successful production deployments per local Monday-started week, per member and
// never summed across members. Coverage is decided in this order, first match wins: no change evidence or an
// unavailable read; no production deployment; a Snapshot saved before success dates were kept; otherwise read.
// A read counts each record whose first success lies in [fromMs, toMs] once, in its success week. fromMs is the
// selected start, or the oldest deployment read when none is; a capped read never starts before that oldest
// deployment, since nothing older was observed, and every week it shows is an observed count. An uncapped read
// draws the weeks before its first deployment as real zeros. toMs is the earlier of the selected end and the read.
// Each week's counted span starts after its Monday only from a selected start or a capped read's oldest
// deployment, and ends before its last millisecond only at toMs; a shorter span is a partial week. `outside`
// marks a capped read whose range ends before the oldest deployment read; any read whose range holds no instant
// (fromMs after toMs) has no weeks.
/** @param {readonly GithubEngineeringMember[]} members @param {ForecastDateWindow} window */
function deploymentFrequencyRecords(members, window) {
  /** @type {DeploymentFrequencyCoverage[]} */
  const coverage = members.map(member => {
    const repository = member.nameWithOwner;
    const changes = member.engineeringFlow?.changes;
    if (!changes) return { repository, status: 'unavailable', reason: 'not-read', reset: null };
    if (changes.status === 'unavailable') {
      return { repository, status: 'unavailable', reason: changes.reason, reset: changes.reset, deploymentsMissing: changes.deploymentsMissing };
    }
    const { deployments } = changes;
    if (deployments.production === 0) {
      return { repository, status: 'no-production', capped: deployments.capped, deploymentsOldestCreatedAt: deployments.oldestCreatedAt };
    }
    if (!changes.productionDeployments) return { repository, status: 'unavailable', reason: 'success-dates-missing', reset: null };
    const oldestMs = Date.parse(/** @type {string} */ (deployments.oldestCreatedAt));
    const startMs = window.from == null ? null : +window.from;
    const fromMs = deployments.capped ? Math.max(startMs ?? oldestMs, oldestMs) : startMs ?? oldestMs;
    const toMs = Math.min(window.to == null ? Infinity : +window.to, Date.parse(changes.readAt));
    const spanFromMs = deployments.capped || startMs !== null ? fromMs : -Infinity;
    const counts = new Map();
    let counted = 0;
    for (const { succeededAt } of changes.productionDeployments) {
      if (succeededAt === null) continue;
      const succeededMs = Date.parse(succeededAt);
      if (!qualityDateInWindow(succeededMs, { from: new Date(fromMs), to: new Date(toMs) })) continue;
      const key = bucketDate(new Date(succeededMs), 'week').getTime();
      counts.set(key, (counts.get(key) || 0) + 1);
      counted++;
    }
    /** @type {Date[] & {dropped?: number}} */
    const axis = fromMs > toMs ? []
      : gapFilledPeriodAxis([bucketDate(new Date(fromMs), 'week').getTime(), bucketDate(new Date(toMs), 'week').getTime()], 'week');
    const weeks = axis.map(start => {
      const next = new Date(start);
      next.setDate(next.getDate() + 7);
      const countedFromMs = Math.max(+start, spanFromMs);
      const countedToMs = Math.min(+next - 1, toMs);
      return { start, count: counts.get(+start) || 0, partial: countedFromMs > +start || countedToMs < +next - 1, countedFromMs, countedToMs };
    });
    return { repository, status: 'read', weeks, dropped: axis.dropped || 0, counted, statusesCapped: deployments.statusesCapped,
      capped: deployments.capped, deploymentsOldestCreatedAt: /** @type {string} */ (deployments.oldestCreatedAt), fromMs, toMs, outside: deployments.capped && toMs < oldestMs };
  });
  return { coverage };
}

// The 85th percentile of the last windowDays complete days against the windowDays before,
// through the shared computeKpiTrend. Days span the first sample's day to the cutoff's own
// day (gap-filled), so a day with no review is a real empty day; the cutoff's day is always
// partial and dropped. cutoffMs is the exclusive end of what was read: the caller passes
// min(readAtMs, end of the date range + 1). A null trend says why, in the order the gates
// apply: fewer than 2 x windowDays complete days, too few samples in a window's pool,
// otherwise a zero earlier 85th percentile (no percentage change exists).
/**
 * @param {readonly EngineeringSample[]} samples
 * @param {number} cutoffMs
 * @param {number} windowDays
 * @returns {{trend: KpiTrend}|{trend: null, reason: 'periods'|'samples'|'zero-baseline', completeDays: number, currN: number, priorN: number}}
 */
function engineeringTrend(samples, cutoffMs, windowDays) {
  const byDay = new Map();
  for (const sample of samples) {
    const key = bucketDate(new Date(sample.at), 'day').getTime();
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(sample.days);
  }
  const cutoffKey = bucketDate(new Date(cutoffMs), 'day').getTime();
  const keys = [...new Set([...byDay.keys(), cutoffKey])].sort((a, b) => a - b);
  const days = gapFilledPeriodAxis(keys, 'day').slice(0, -1).map(date => {
    const values = byDay.get(date.getTime()) || [];
    return { date, values, n: values.length };
  });
  const trend = computeKpiTrend(days, { statKind: 'p85', perBucketFloor: 4, minPoolN: 8, flatTol: 2, deltaMode: 'pct', window: windowDays });
  if (trend) return { trend };
  /** @param {number} from @param {number} to */
  const pooled = (from, to) => days.slice(Math.max(0, from), Math.max(0, to)).reduce((n, day) => n + day.n, 0);
  const currN = pooled(days.length - windowDays, days.length);
  const priorN = pooled(days.length - 2 * windowDays, days.length - windowDays);
  const reason = days.length < 2 * windowDays ? 'periods' : (currN < 8 || priorN < 8 ? 'samples' : 'zero-baseline');
  return { trend: null, reason, completeDays: days.length, currN, priorN };
}
