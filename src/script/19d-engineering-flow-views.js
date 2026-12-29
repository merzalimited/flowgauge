// ============================================================================
// ENGINEERING FLOW VIEWS: the Review Response Time, Change Lead Time and Deployment Frequency cards' evidence
// ============================================================================
// reviewResponseView(), changeLeadView() and deploymentFrequencyView() each read the stored evidence once
// per refresh from the pure records in 06c-engineering-flow.js, and each card's charts take that view as their
// deferred bindArg. A view that read nothing has no records, so a distribution or series cannot be taken from
// it without a check; the footnote, records and trend sentence take only the view that read. An unavailable or
// empty distribution is one card-empty message and no figure, and a null trend hides only the comparison: its
// reason is the sentence and the distribution stays. The card text is built here; 19c writes it to the page.

/**
 * @typedef {{lead: string, next: string}} EngineeringGap
 * @typedef {ReturnType<typeof reviewResponseRecords>} ReviewResponseRecords
 * @typedef {ReturnType<typeof changeLeadTimeRecords>} ChangeLeadRecords
 * @typedef {Extract<DeploymentFrequencyCoverage, {status: 'read'}>} DeploymentFrequencyRead
 * @typedef {{gaps: EngineeringGap[], records: ReviewResponseRecords, unit: DurationUnit, readAtMs: number}} ReviewResponseReadView
 * @typedef {{gaps: EngineeringGap[], records: null, unit: 'days', readAtMs: number|null}|ReviewResponseReadView} ReviewResponseView
 * @typedef {{gaps: EngineeringGap[], absent: EngineeringGap[], records: ChangeLeadRecords, unit: DurationUnit, readAtMs: number}} ChangeLeadReadView
 * @typedef {{gaps: EngineeringGap[], absent: EngineeringGap[], records: null, unit: 'days', readAtMs: null}|ChangeLeadReadView} ChangeLeadView
 * @typedef {{coverage: DeploymentFrequencyCoverage[], shown: DeploymentFrequencyRead, gap: null}} DeploymentFrequencyChartView
 * @typedef {{coverage: DeploymentFrequencyCoverage[], shown: DeploymentFrequencyCoverage|null, gap: EngineeringGap}|DeploymentFrequencyChartView} DeploymentFrequencyView
 * @typedef {{trend: string|null, footnote: string, entries: [string, string][]}} EngineeringCardText
 */

const REVIEW_NOT_TIMED = {
  'draft-history-capped': 'Not timed: its draft history runs beyond the read',
  'draft-history-unreadable': 'Not timed: its draft state and draft history disagree',
  'reviews-capped': 'Not timed: its reviews run beyond the read',
  'author-unknown': 'Not timed: its author could not be identified',
};

// The load every next action names: the repository load, or the Project load that read its items' repositories.
const engineeringLoad = () => githubEngineeringLoadWord(state);

// The repository a card shows when it shows one: the selected one or, with none selected or the selected one no
// longer loaded, the first.
function engineeringShownMember() {
  const members = githubEngineeringMembers(state);
  return members.find(member => member.nameWithOwner === state.engineeringRepository) || members[0];
}

// The members Review response time and Change lead time pool: every member of a repository load. A Project's
// repositories are never pooled, so on a Project it is the one repository shown.
function engineeringPooledMembers() {
  return state.githubProject ? [engineeringShownMember()] : githubEngineeringMembers(state);
}

// A human review remains evidence even outside the selected date range or while the pull request was a draft.
function hasHumanReview() {
  return engineeringPooledMembers().some(member => {
    const read = member.engineeringFlow?.reviews;
    return read?.status === 'read' && read.pullRequests.some(pull => pull.firstResponseAt != null);
  });
}

/** @param {ChangeLeadView} view */
function productionStatus(view) {
  const coverage = view.records?.coverage || [];
  if (coverage.some(member => member.status === 'read')) return null;
  if (view.gaps.length) return engineeringGapSentences(view.gaps).join(' ');
  if (coverage.some(member => member.status === 'no-production' && member.capped)) return engineeringGapSentences(view.absent).join(' ');
  return 'Inactive on this repo';
}

// Only Projects restrict the duration samples to a single repository.
function engineeringSelectableRepositories() {
  return state.githubProject ? githubEngineeringMembers(state).map(member => member.nameWithOwner) : [];
}

const engineeringAccessNext = () => engineeringLoad() === 'Project'
  ? "Check the GitHub App's access to the repository, then load the Project again."
  : "Check the GitHub App's access to the repository, then load it again.";

// What to do when the read stopped at its request cap: a Project reads every repository its items live in, so
// the one left unread is loaded on its own.
/** @param {string} repository */
const engineeringRequestCapNext = repository => engineeringLoad() === 'Project' ? `Load ${repository} from Choose repository.` : 'Load fewer repositories.';

// When to load again after GitHub's hourly request budget ran out, at the reset GitHub named if any.
/** @param {string|null} reset */
function engineeringBudgetNext(reset) {
  if (!reset) return `Load the ${engineeringLoad()} again later.`;
  return `Load the ${engineeringLoad()} again after ${new Date(reset).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.`;
}

// Why a member holds no reviews or deployments yet, by where the read stands.
/** @param {'pull request reviews'|'deployments'} evidence @returns {EngineeringGap} */
function engineeringNotReadGap(evidence) {
  const again = `Load the ${engineeringLoad()} again.`;
  const stopped = { lead: `Reading from GitHub stopped before ${evidence} were read.`, next: again };
  return {
    reading: { lead: `Still reading ${evidence}.`, next: 'They appear when the read finishes.' },
    stopped,
    failed: stopped,
    'signed-out': { lead: `The GitHub sign-in ended before ${evidence} were read.`, next: `Connect with GitHub, then load the ${engineeringLoad()} again.` },
    saved: { lead: `This Snapshot was saved before ${evidence} were read.`, next: again },
  }[githubStagedReadPhase()];
}

// Why one member's reviews are missing, and what to do about it.
/** @param {Pick<Extract<ReviewResponseCoverage, {status: 'unavailable'}>, 'repository'|'reason'|'reset'>} member @returns {EngineeringGap} */
function reviewResponseGap({ repository, reason, reset }) {
  const gaps = {
    'not-read': engineeringNotReadGap('pull request reviews'),
    'read-failed': { lead: `Pull request reviews could not be read for ${repository}.`, next: `Load the ${engineeringLoad()} again.` },
    'request-cap': { lead: `Reviews for ${repository} were not read: the review read stops after 300 GitHub requests.`, next: engineeringRequestCapNext(repository) },
    budget: { lead: `Reviews for ${repository} were not read: GitHub's hourly request budget ran out.`, next: engineeringBudgetNext(reset) },
    access: { lead: `Reviews for ${repository} were not read: GitHub refused access to its pull requests.`, next: engineeringAccessNext() },
  };
  return gaps[reason];
}

// The card's one read of the stored evidence. `records` is null when no member was read, and
// `gaps` names every member that was not. `unit` follows the timed durations' 85th percentile,
// as Lead Time's does.
/** @returns {ReviewResponseView} */
function reviewResponseView() {
  const members = engineeringPooledMembers();
  const readAtMs = Math.max(...members.map(member => member.engineeringFlow ? Date.parse(member.engineeringFlow.readAt) : -Infinity));
  const records = reviewResponseRecords(members, state.dateRange, readAtMs);
  const gaps = records.coverage.filter(member => member.status === 'unavailable').map(reviewResponseGap);
  if (!records.coverage.some(member => member.status === 'read')) return { gaps, records: null, unit: 'days', readAtMs };
  const unit = records.samples.length ? durationDisplayUnit(records.samples.map(sample => ({ value: sample.days }))) : 'days';
  return { gaps, records, unit, readAtMs };
}

// A duration in the card's unit; past the hours axis's one day it reads days, as the scatter does.
/** @param {number} days @param {DurationUnit} unit */
function engineeringDuration(days, unit) {
  const shown = unit === 'hours' && days > HOURS_BELOW_DAYS ? 'days' : unit;
  return `${fmtDuration(days, shown)} ${shown}`;
}

/** @param {readonly EngineeringGap[]} gaps */
const engineeringGapSentences = gaps => [...new Set(gaps.map(gap => `${gap.lead} ${gap.next}`))];

// The first missing member's lead and next action, then every other member's.
/** @param {readonly EngineeringGap[]} gaps */
function engineeringGapsMessage(gaps) {
  const [first] = gaps;
  return { lead: first.lead, rest: [first.next, ...engineeringGapSentences(gaps).slice(1)].join(' ') };
}

// The message both charts show when there is no distribution: every missing member, or why no
// pull request was timed.
/** @param {ReviewResponseView} view */
function reviewResponseEmptyMessage(view) {
  if (!view.records) return engineeringGapsMessage(view.gaps);
  return state.dateRange.from || state.dateRange.to
    ? { lead: 'No pull request had its first review in this date range.', rest: 'Widen the date range.' }
    : { lead: 'No pull request has had a first review since it became ready.', rest: `Load the ${engineeringLoad()} again later.` };
}

// The card's comparison sentence, over the comparison window in days. `of` names what the days
// hold (reviews, deployments) and `timed` the sample (timed pull requests, timed commits).
/** @param {ReviewResponseReadView|ChangeLeadReadView} view @param {{of: string, timed: string}} words */
function engineeringTrendSentence(view, { of, timed }) {
  const windowDays = /** @type {number} */ (state.trendWindowDays);
  const cutoffMs = Math.min(view.readAtMs, state.dateRange && state.dateRange.to ? +state.dateRange.to + 1 : Infinity);
  const result = engineeringTrend(view.records.samples, cutoffMs, windowDays);
  if (result.trend) {
    const { direction, currStat, priorStat } = result.trend;
    const move = { down: 'down from', up: 'up from', flat: 'about the same as' }[direction];
    return `85th percentile over the last ${windowDays} days: ${engineeringDuration(currStat, view.unit)}, ${move} ${engineeringDuration(priorStat, view.unit)} in the ${windowDays} days before.`;
  }
  if (result.reason === 'periods') return `No comparison yet: it needs ${2 * windowDays} days of ${of}, and these cover ${result.completeDays}.`;
  if (result.reason === 'samples') {
    return `Too few to compare: it needs at least 8 ${timed} in each of the last two ${windowDays}-day spans, and these hold ${result.priorN} and ${result.currN}.`;
  }
  return `No comparison: the 85th percentile of the earlier ${windowDays} days is zero, so a change cannot be stated as a percentage.`;
}

/** @param {ReviewResponseReadView} view */
function reviewResponseFootnote(view) {
  const { counts, waiting, coverage } = view.records;
  const notTimed = [
    counts.waiting && `${counts.waiting} still waiting (longest ${engineeringDuration(waiting[0].days, view.unit)})`,
    counts.closedNoResponse && `${counts.closedNoResponse} closed with no review response`,
    counts.respondedWhileDraft && `${counts.respondedWhileDraft} responded to while a draft`,
    counts.draft && `${counts.draft} ${counts.draft === 1 ? 'still a draft' : 'still drafts'}`,
    counts.notTimed && `${counts.notTimed} with incomplete GitHub evidence, each named below`,
  ].filter(Boolean);
  const capped = coverage.filter(member => member.status === 'read').filter(member => member.capped).map(member =>
    `Read the newest 200 pull requests${coverage.length > 1 ? ` of ${member.repository}` : ''}, created since ${formatScopeDate(new Date(/** @type {string} */ (member.oldestCreatedAt)))}.`);
  return [
    ...engineeringGapSentences(view.gaps),
    `Timed ${counts.timed} of ${plural(counts.total, 'pull request')}.`,
    ...(counts.returnedToDraft ? [`${counts.returnedToDraft} of them went back to draft before their first review; that time is included.`] : []),
    'Timed reviews and closures with no review count only within this date range; the rest count at any date.',
    ...(notTimed.length ? [`Not timed: ${notTimed.join(', ')}.`] : []),
    'Work-item filters do not apply.',
    ...capped,
  ].join(' ');
}

// Still waiting first, longest first; then the timed pull requests, newest first review first;
// then those the read could not time.
/** @param {ReviewResponseReadView} view @returns {[string, string][]} */
function reviewResponseEntries(view) {
  const { samples, waiting, notTimed } = view.records;
  return [
    ...waiting.map(pull => /** @type {[string, string]} */ ([pull.key, `Still waiting: ${engineeringDuration(pull.days, view.unit)} since ready for review`])),
    ...[...samples].sort((a, b) => b.at - a.at).map(sample => /** @type {[string, string]} */ ([sample.key, `First review after ${engineeringDuration(sample.days, view.unit)}`])),
    ...notTimed.map(pull => /** @type {[string, string]} */ ([pull.key, REVIEW_NOT_TIMED[pull.reason]])),
  ];
}

// What the Review Response Time card writes: null when no member was read, and no comparison while no
// pull request was timed.
/** @param {ReviewResponseView} view @returns {EngineeringCardText|null} */
function reviewResponseCardText(view) {
  if (!view.records) return null;
  return {
    trend: view.records.samples.length > 0 ? engineeringTrendSentence(view, { of: 'reviews', timed: 'timed pull requests' }) : null,
    footnote: reviewResponseFootnote(view),
    entries: reviewResponseEntries(view),
  };
}

const changeLeadDeployNext = () => `Deploy to a production environment, then load the ${engineeringLoad()} again.`;
const CHANGE_LEAD_NOT_TIMED = {
  untraced: 'Not timed: this exact merge never deployed to production',
  'outside-history': 'Not timed: merged before the deployments read',
  'statuses-capped': 'Not timed: too many deployment statuses to read',
  'commits-capped': 'Not timed: 250+ commits, too many to read',
  'commits-not-read': 'Not timed: only the newest 100 deployed pull requests are read',
  'commits-unreadable': "Not timed: GitHub couldn't return its commits",
  'commits-after-deployment': 'Not timed: every commit dated after deploy',
};

// Each cast on an oldest-record date below (this and the next two functions, and the review footnote) holds
// because a capped read carries its oldest date; a hand-altered Snapshot can reach one with null, and the
// sentence then reads the epoch date.
// The sentences for the two history limits a member's read hit, each with the oldest record it reached;
// `of` names the repository where the card holds several.
/** @param {{deploymentsCapped?: boolean, deploymentsOldestCreatedAt?: string|null, pullsCapped?: boolean, pullsOldestCreatedAt?: string|null}} limits @param {string} of */
function changeLeadHistoryLimits({ deploymentsCapped, deploymentsOldestCreatedAt, pullsCapped, pullsOldestCreatedAt }, of) {
  return [
    deploymentsCapped && `Only the newest 300 deployments${of} were read, back to ${formatScopeDate(new Date(/** @type {string} */ (deploymentsOldestCreatedAt)))}.`,
    pullsCapped && `Only the newest 300 closed pull requests${of} were read, opened since ${formatScopeDate(new Date(/** @type {string} */ (pullsOldestCreatedAt)))}.`,
  ].filter(Boolean);
}

// The sentence for a member read with no production deployment. A capped deployment read never asserts
// that none exists: it names the newest 300 it read.
/** @param {{repository: string, capped: boolean, deploymentsOldestCreatedAt: string|null}} member */
function productionDeploymentAbsence({ repository, capped, deploymentsOldestCreatedAt }) {
  return capped ? `No production deployment in the newest 300 deployments for ${repository}, back to ${formatScopeDate(new Date(/** @type {string} */ (deploymentsOldestCreatedAt)))}. Older ones weren't read.`
    : `No production deployment found for ${repository}.`;
}

// Why one member's deployments are missing or hold no production deployment, and what to do about it.
// A member with no production deployment still states its pull request limit, since it may hold older ones.
/** @param {Extract<ChangeLeadCoverage, {status: 'unavailable'|'no-production'}>} member @returns {EngineeringGap} */
function changeLeadGap(member) {
  const { repository } = member;
  if (member.status === 'no-production') {
    const { capped, deploymentsOldestCreatedAt, pullsCapped, pullsOldestCreatedAt } = member;
    const limits = changeLeadHistoryLimits({ pullsCapped, pullsOldestCreatedAt }, ` of ${repository}`);
    return { lead: [productionDeploymentAbsence({ repository, capped, deploymentsOldestCreatedAt }), ...limits].join(' '), next: changeLeadDeployNext() };
  }
  const { reason, reset } = member;
  const login = reason === 'permission' ? member.deploymentsMissing[0] : '';
  const gaps = {
    'not-read': engineeringNotReadGap('deployments'),
    permission: { lead: `Deployments for ${repository} were not read: the Flowgauge GitHub App on ${login} lacks Deployments: read.`,
      next: `Approve the app's updated permissions for ${login} in GitHub, or ask an owner of ${login} to, then load the ${engineeringLoad()} again.` },
    access: { lead: `Deployments for ${repository} were not read: GitHub refused access to them.`, next: engineeringAccessNext() },
    'read-failed': { lead: `Deployments could not be read for ${repository}.`, next: `Load the ${engineeringLoad()} again.` },
    'request-cap': { lead: `Deployments for ${repository} were not read: the read stops after 300 GitHub requests.`, next: engineeringRequestCapNext(repository) },
    budget: { lead: `Deployments for ${repository} were not read: GitHub's hourly request budget ran out.`, next: engineeringBudgetNext(reset) },
  };
  return gaps[reason];
}

// The card's one read of the stored evidence. `records` is null when no member's deployments were
// read; `gaps` names every member whose were not, and `absent` every member read with no production
// deployment. `unit` follows the timed durations' 85th percentile, as Lead Time's does.
/** @returns {ChangeLeadView} */
function changeLeadView() {
  const records = changeLeadTimeRecords(engineeringPooledMembers(), state.dateRange);
  const gaps = records.coverage.filter(member => member.status === 'unavailable').map(changeLeadGap);
  const absent = records.coverage.filter(member => member.status === 'no-production').map(changeLeadGap);
  if (records.readAtMs === null) return { gaps, absent, records: null, unit: 'days', readAtMs: null };
  const unit = records.samples.length ? durationDisplayUnit(records.samples.map(sample => ({ value: sample.days }))) : 'days';
  return { gaps, absent, records, unit, readAtMs: records.readAtMs };
}

// The message both charts show when there is no distribution: every member whose deployments were not
// read; with none read that has a production deployment, those that have none; otherwise why no commit was timed.
/** @param {ChangeLeadView} view */
function changeLeadEmptyMessage(view) {
  if (!view.records) return engineeringGapsMessage(view.gaps);
  if (!view.records.coverage.some(member => member.status === 'read')) return engineeringGapsMessage([...view.absent, ...view.gaps]);
  return state.dateRange.from || state.dateRange.to
    ? { lead: 'No production deployment in this date range shipped a timed commit.', rest: 'Widen the date range.' }
    : { lead: 'No commit has been traced to a production deployment.', rest: `Load the ${engineeringLoad()} again after the next production deployment.` };
}

// With no member read the empty message already states the gaps, so the footnote leaves them out.
/** @param {ChangeLeadReadView} view */
function changeLeadFootnote(view) {
  const { samples, counts, coverage } = view.records;
  const timedPulls = new Set(samples.map(sample => sample.key)).size;
  /** @param {string} repository */
  const of = repository => coverage.length > 1 ? ` of ${repository}` : '';
  const limits = coverage.filter(member => member.status === 'read').flatMap(member => [
    ...changeLeadHistoryLimits(member, of(member.repository)),
    member.statusesCapped > 0 && `${plural(member.statusesCapped, 'production deployment')}${of(member.repository)} had too many statuses to date their success.`,
  ]).filter(Boolean);
  return [
    ...(coverage.some(member => member.status === 'read') ? engineeringGapSentences([...view.gaps, ...view.absent]) : []),
    `Timed ${plural(counts.timed, 'commit')} from ${timedPulls} of ${plural(timedPulls + counts.awaiting + counts.notTimed, 'merged pull request')}.`,
    'Rebased commits look faster than they were.',
    "Work-item filters don't apply.",
    ...limits,
  ].join(' ');
}

// Awaiting first, longest first; then the timed pull requests, newest deployment first; then those
// the read could not time. changeLeadTimeRecords counts the commits dated after a deployment only in
// total, so each timed pull request's share is its stored commit times less its samples.
/** @param {ChangeLeadReadView} view @returns {[string, string][]} */
function changeLeadEntries(view) {
  const { samples, awaiting, notTimed } = view.records;
  const commitTimes = new Map(engineeringPooledMembers().flatMap(member => (member.engineeringFlow?.changes?.status === 'read' ? member.engineeringFlow.changes.merges : [])
    .map(merge => /** @type {[string, number]} */ ([`${member.nameWithOwner}#${merge.number}`, merge.committedAt.length]))));
  const timed = new Map();
  for (const sample of samples) {
    if (!timed.has(sample.key)) timed.set(sample.key, { at: sample.at, days: [] });
    timed.get(sample.key).days.push(sample.days);
  }
  return [
    ...awaiting.map(pull => /** @type {[string, string]} */ ([pull.key, `Waiting to deploy: ${engineeringDuration(pull.days, view.unit)} since merge`])),
    ...[...timed].sort(([, a], [, b]) => b.at - a.at).map(([key, pull]) => {
      const late = /** @type {number} */ (commitTimes.get(key)) - pull.days.length;
      return /** @type {[string, string]} */ ([key, `${plural(pull.days.length, 'commit')}, longest ${engineeringDuration(Math.max(...pull.days), view.unit)}`
        + (late ? ` (${late} dated after deploy, left out)` : '')]);
    }),
    ...notTimed.map(pull => /** @type {[string, string]} */ ([pull.key, CHANGE_LEAD_NOT_TIMED[pull.reason]])),
  ];
}

// What the Change Lead Time card writes: null when no member's deployments were read, and no comparison
// while no commit was timed.
/** @param {ChangeLeadView} view @returns {EngineeringCardText|null} */
function changeLeadCardText(view) {
  if (!view.records) return null;
  return {
    trend: view.records.samples.length > 0 ? engineeringTrendSentence(view, { of: 'deployments', timed: 'timed commits' }) : null,
    footnote: changeLeadFootnote(view),
    entries: changeLeadEntries(view),
  };
}

// Why one member has no weeks to draw, and what to do about it; null when it has weeks. The unavailable
// reasons take Change Lead Time's copy, and no production deployment its absence sentence alone.
/** @param {DeploymentFrequencyCoverage} member @returns {EngineeringGap|null} */
function deploymentFrequencyGap(member) {
  const { repository } = member;
  if (member.status === 'no-production') return { lead: productionDeploymentAbsence(member), next: changeLeadDeployNext() };
  if (member.status === 'unavailable') {
    if (member.reason === 'success-dates-missing') return { lead: 'This Snapshot was saved before deployment success dates were kept.', next: `Load the ${engineeringLoad()} again.` };
    return changeLeadGap(member);
  }
  if (member.weeks.length) return null;
  // With no start selected, a range ending before the oldest deployment leaves no week to count from on any read.
  if (member.outside || state.dateRange.from == null) {
    return { lead: `The date range ends before the oldest deployment read for ${repository} (${formatScopeDate(new Date(member.deploymentsOldestCreatedAt))}).`,
      next: 'Widen the date range.' };
  }
  // The range starts after the read, so toMs is the read instant.
  return { lead: `The date range starts after ${repository} was read (${formatScopeDate(new Date(member.toMs))}).`, next: `Load the ${engineeringLoad()} again.` };
}

// The card's one read of the stored evidence: every member's coverage, and the member shown, which is the
// selected repository or, with none selected or the selected one no longer loaded, the first. The card never
// sums members.
/** @returns {DeploymentFrequencyView} */
function deploymentFrequencyView() {
  const { coverage } = deploymentFrequencyRecords(githubEngineeringMembers(state), state.dateRange);
  const shown = coverage.find(member => member.repository === state.engineeringRepository) || coverage[0];
  const gap = deploymentFrequencyGap(shown);
  if (gap) return { coverage, shown, gap };
  // deploymentFrequencyGap is null only for a read member that has weeks.
  return { coverage, shown: /** @type {DeploymentFrequencyRead} */ (shown), gap };
}

// What the shown member's bars count and leave out, then every other member's gap.
/** @param {DeploymentFrequencyChartView} view */
function deploymentFrequencyFootnote({ coverage, shown }) {
  const several = coverage.length > 1;
  const of = several ? ` of ${shown.repository}` : '';
  const others = coverage.filter(member => member !== shown).map(deploymentFrequencyGap).filter(gap => gap !== null);
  const observed = shown.capped ? [
    ...changeLeadHistoryLimits({ deploymentsCapped: true, deploymentsOldestCreatedAt: shown.deploymentsOldestCreatedAt }, of),
    `Counts${several ? ` for ${shown.repository}` : ''} are the deployments observed and may be incomplete in any week shown: `
      + `a deployment created before ${formatScopeDate(new Date(shown.deploymentsOldestCreatedAt))} that succeeded later wasn't read.`,
  ] : [];
  return [
    "Counts each production deployment once, in the week it first succeeded; deployments that never succeeded aren't counted.",
    'Weeks start on Monday; faded bars are partial weeks.',
    ...observed,
    ...(shown.statusesCapped ? [`${plural(shown.statusesCapped, 'production deployment')}${of} had too many statuses to date their success; they aren't counted.`] : []),
    ...(shown.dropped ? [`Showing the most recent ${shown.weeks.length.toLocaleString()} weeks (${shown.dropped.toLocaleString()} earlier omitted).`] : []),
    ...engineeringGapSentences(others),
    "Work-item filters don't apply.",
  ].join(' ');
}

// One row per member: its count over the weeks drawn, or its gap.
/** @param {DeploymentFrequencyCoverage[]} coverage @returns {[string, string][]} */
function deploymentFrequencyEntries(coverage) {
  return coverage.map(member => {
    const gap = deploymentFrequencyGap(member);
    if (gap) return [member.repository, gap.lead];
    // A null gap means a read member with weeks.
    const read = /** @type {DeploymentFrequencyRead} */ (member);
    const deployments = plural(read.counted, 'successful production deployment');
    const span = `${plural(read.weeks.length, 'week')}, ${formatScopeDate(new Date(read.fromMs))} to ${formatScopeDate(new Date(read.toMs))}`;
    return [read.repository, read.capped ? `${deployments} observed in ${span} (may be incomplete)` : `${deployments} in ${span}`];
  });
}

// What the Deployment Frequency card writes: no footnote while the shown member has a gap, which a lone
// member's chart message already states.
/** @param {DeploymentFrequencyView} view @returns {{footnote: string|null, entries: [string, string][]}} */
function deploymentFrequencyCardText(view) {
  return {
    footnote: view.gap ? null : deploymentFrequencyFootnote(view),
    entries: view.coverage.length > 1 || !view.gap ? deploymentFrequencyEntries(view.coverage) : [],
  };
}
