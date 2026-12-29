function bugSnapshotInnerHTML() {
  if (state.githubRepository) return html`<div class="quality-chart-title">Open bug backlog by status</div><p class="card-empty">${GITHUB_REPOSITORY_NO_STAGES}</p>`;
  const tip = 'Every bug open right now, by status: today’s quality backlog. A tall To Do stack is unstarted defect debt piling up. Click a status bar to list those bugs and clear the oldest first. Deliberately ignores the date filter (an old bug still open is still your problem) and the Issue Type filter, like the rest of this cluster.';
  return html`
    <div class="quality-chart-title">
      Open bug backlog by status
      <button class="btn btn-ghost btn-icon info-btn" data-tip="${tip}" type="button" aria-label="About the open bug backlog snapshot"></button>
      <span class="quality-legend" aria-hidden="true">
        <span class="quality-legend-item"><span class="quality-legend-swatch" style="background:rgb(var(--cat-todo-rgb))"></span>To&nbsp;Do</span>
        <span class="quality-legend-item"><span class="quality-legend-swatch" style="background:rgb(var(--cat-active-rgb))"></span>In&nbsp;Progress</span>
        <span class="quality-legend-item" data-cat="wait" hidden><span class="quality-legend-swatch" style="background:rgb(var(--cat-wait-rgb))"></span>Waiting</span>
      </span>
      <button type="button" class="btn btn-ghost chart-list-btn" id="bugStatusListBtn" aria-label="List statuses in Open bug backlog by status" hidden>List statuses</button>
    </div>
    <div class="chart-wrap"><canvas id="bugStatusChart" role="img" aria-label="Open bugs by status: count of currently-unresolved bugs in each workflow status."></canvas></div>`;
}
function bugFlowInnerHTML() {
  return html`
    <div class="quality-chart-title">
      <span id="bugChartTitle">Bugs opened vs closed</span>
      <button class="btn btn-ghost btn-icon info-btn" data-kpi-action="quality-flow" type="button" aria-label="About the bug flow chart"></button>
      <div class="period-toggle" role="group" aria-label="Bug chart">
        <button type="button" data-quality-mode="weekly" aria-pressed="true" class="active">Weekly</button>
        <button type="button" data-quality-mode="backlog" aria-pressed="false">Backlog</button>
      </div>
      <button type="button" id="bugWeeks" class="btn btn-ghost chart-list-btn" hidden>List weeks</button>
    </div>
    <div class="card-subtitle" id="bugChartSubtitle"></div>
    <div class="card-subtitle" id="bugChartScope"></div>
    <div class="chart-wrap flow-bar-frame">
      <div class="flow-bar-legend">
        <button class="btn btn-ghost" type="button" data-flow-series="0" aria-pressed="true"><span class="flow-bar-swatch" style="background:var(--chart-opened)" aria-hidden="true"></span><span class="flow-bar-label">Opened</span></button>
        <button class="btn btn-ghost" type="button" data-flow-series="1" aria-pressed="true"><span class="flow-bar-swatch" style="background:var(--chart-closed)" aria-hidden="true"></span><span class="flow-bar-label">Closed</span></button>
      </div>
      <div class="flow-bar-viewport" role="region" aria-label="Bugs opened versus closed chart" tabindex="0" aria-describedby="bugFlowHint">
        <div class="flow-bar-plot"><canvas id="bugChart" role="img" aria-label="Bugs opened versus closed over time."></canvas></div>
      </div>
      <p class="flow-bar-hint" id="bugFlowHint">Wide date ranges scroll horizontally. Focus the chart and use Left or Right Arrow, or drag the scrollbar.</p>
      <p class="flow-bar-print-note">Full-range overview. For individual weeks in dense charts, use the interactive dashboard.</p>
    </div>`;
}

// One pull request's Review rounds entry: the count and where it came from, or why it is unavailable and what to
// do next. `sourceLabel` names what to reload; `repository` is the pull request's own.
/** @param {QualityReviewRounds} result @param {string} sourceLabel @param {string} repository @returns {string} */
function reviewRoundsEntryText(result, sourceLabel, repository) {
  /** @param {number} n @param {string} one @param {string} many */
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  if (result.source === 'line') {
    return `${result.unit === 'passes' ? count(result.rounds, 'reviewer pass', 'reviewer passes') : count(result.rounds, 'round', 'rounds')}, from its review line`;
  }
  if (result.source === 'github') {
    return `${count(result.rounds, 'round', 'rounds')}, from GitHub reviews`
      + (result.reviewed ? '' : ': no person other than its author reviewed it')
      + (result.lineIgnored ? '; its review line is not in the documented form' : '');
  }
  const addLine = 'Add a review line to count it.';
  const gap = result.gap === 'not-read' ? engineeringNotReadGap('pull request reviews')
    : result.gap === 'reviews-unavailable' ? reviewResponseGap(result) : null;
  const why = gap ? `${gap.lead} ${gap.next}` : /** @type {Record<string, string>} */ ({
    'invalid-line': `Its review line is not in the documented form. Correct it and reload the ${sourceLabel}.`,
    'other-repository': engineeringLoad() === 'Project'
      ? `Its repository ${repository} holds no item on this Project, so its reviews were not read. ${addLine}`
      : `Its repository ${repository} was not loaded. Add it in Choose repository and load again, or add a review line.`,
    'beyond-read': `It is older than the newest 200 pull requests the review read covers. ${addLine}`,
    'not-in-read': `The review read did not include it. Load the ${engineeringLoad()} again.`,
    'reviews-capped': `It has more reviews than the read covers. ${addLine}`,
    'author-unknown': `Its author's account could not be identified, so their own reviews cannot be left out. ${addLine}`,
    'rounds-not-read': `This Snapshot was saved before review rounds were counted from GitHub reviews. Load the ${engineeringLoad()} again.`,
  })[result.gap];
  return `Unavailable: ${why}`;
}

/**
 * The CI figure as its notes read it: a note naming a field is shown only under the reason whose result carries it.
 * @typedef {ReturnType<typeof computeQualityFigures>} QualityFigures
 * @typedef {Omit<QualityFigures, 'ci'> & {ci: Extract<QualityFigures['ci'], {numerator: number}> & {logins?: string[]}}} QualitySignalFigures
 */
function qualitySelection() {
  const selected = getFilteredRowsIgnoringDate('type');
  const githubMarker = state.githubRepository || state.githubProject;
  const bugs = selected.filter(isBug);
  const coverage = chartCoverageBounds('bugs', Math.min(earliestDateMs(bugs, row => row.created),
    earliestDateMs(bugs.filter(row => isCompleted(row)), getCompletionDate)));
  // The dataset endpoint is an observed event. Convert it to an exclusive bound without extending a selected TO.
  // A cancelled bug's Resolved counts here only, because datasetCoverageEnd also feeds the forecasts.
  const nowMs = Date.now();
  let reachMs = datasetCoverageEnd(nowMs)?.getTime() ?? -Infinity;
  for (const row of state.rows) {
    const resolvedMs = row.resolved?.getTime() ?? NaN;
    if (isBug(row) && isCancelled(row) && resolvedMs > reachMs) reachMs = resolvedMs;
  }
  if (Number.isFinite(reachMs)) coverage.cutoffMs = Math.min(reachMs, state.dateRange.to ? +state.dateRange.to : Infinity, nowMs) + 1;
  /** @type {QualityDependencies} */
  const dependencies = {
    coverage,
    completedRowsOf: getCompleted,
    isCompleted,
    isCancelled,
    completionDateOf: getCompletionDate,
    statusCategoryOf: effectiveStatusCategory,
    inputFormat: state.inputFormat,
    stageIndexOf: state.stageIndexOf,
    categoryOf: status => state.statusCategoriesById[status] || null,
    bugPredicate: isBug,
    keylessBugs: state.keylessRows.filter(isBug),
    members: githubEngineeringMembers(state),
    ciPermissions: /** @type {QualityCiPermissions|null|undefined} */ (githubMarker?.ciPermissions),
    ciBudgetReset: githubMarker?.ciBudgetReset,
  };
  return { selected, dependencies };
}

function selectedBugFlow() {
  const { selected, dependencies } = qualitySelection();
  return qualityBugFlow(selected, state.dateRange, dependencies);
}

function qualitySignalsHtml() {
  const { selected, dependencies } = qualitySelection();
  const githubMarker = state.githubRepository || state.githubProject;
  const figures = /** @type {QualitySignalFigures} */ (computeQualityFigures(selected, state.dateRange, dependencies));
  const { context, bugRate, reviews, reverts, ci, history, flow } = figures;
  let { result } = figures;
  const scope = state.dateRange.from || state.dateRange.to
    ? `${state.dateRange.from ? formatScopeDate(state.dateRange.from) : 'earliest record'} to ${state.dateRange.to ? formatScopeDate(state.dateRange.to) : 'latest record'}`
    : 'All available history';
  let note = '';
  let bugNote = '';
  if (context.missingCompletionCount || context.missingCreatedCount) {
    const gaps = [];
    if (context.missingCompletionCount) {
      const sources = [];
      if (context.missingJiraCompletionCount) sources.push(state.liveActive ? 'Jira: fix Resolved or Status Category Changed on the issue, then refresh the board' : 'Jira: include or fix Resolved or Status Category Changed, then reload the export');
      if (context.missingGithubCompletionCount) sources.push('GitHub: reload the Project to retrieve close dates and Done history, then inspect the work item if dates remain missing');
      gaps.push(`${context.missingCompletionCount} delivered candidate${context.missingCompletionCount === 1 ? '' : 's'} without a completion date. ${sources.join('. ')}.`);
    }
    if (context.missingCreatedCount) gaps.push(`${context.missingCreatedCount} in-window deliver${context.missingCreatedCount === 1 ? 'y' : 'ies'} without a Created date. Restore Created dates and reload the source.`);
    note = gaps.join(' ');
    bugNote = note;
  } else {
    // computeQualityFigures computes both rates whenever no delivered candidate lacks a date.
    const returned = /** @type {NonNullable<typeof result>} */ (result);
    const intake = /** @type {NonNullable<typeof bugRate>} */ (bugRate);
    const noDeliveriesNote = 'No work was delivered in this window. Widen the date window or adjust work-item filters.';
    note = ({
      'no-deliveries': noDeliveriesNote,
      'snapshot-history': IS_DESKTOP
        ? 'Transition history is unavailable in this export. Load a transition export or a GitHub Project with complete Status history.'
        : 'Transition history is unavailable in this export. Load a CSV that includes status transitions.',
      'missing-history': 'Status history is missing for delivered work. Load a transition export or reload the source with Status history.',
      'malformed-history': 'Some transition rows are malformed. Correct the transition export or reload the source.',
      'partial-history': 'Status history has a gap before delivery. Correct the transition export or reload the source.',
      'unknown-stage': 'A move uses a stage outside the configured workflow. Review the stage editor and reload the source if history is incomplete.',
    })[/** @type {string} */ (returned.reason)] || `${returned.numerator} of ${returned.denominator} delivered item${returned.denominator === 1 ? '' : 's'} moved backward before first delivery.`;
    bugNote = ({
      'no-deliveries': noDeliveriesNote,
      'unknown-type': figures.intake.undated.some(row => !row.type?.trim())
        ? 'An item without an issue type has no Created date. Restore issue types and Created dates, then reload the source.'
        : state.githubRepository
          ? `Issue Type is missing or conflicting for work that may have been created in this window. Give those issues a single recognized type label, such as bug, then reload the ${/** @type {{kind?: 'repositories'}} */ (state.githubRepository).kind === 'repositories' ? 'repositories' : 'repository'}.`
          : IS_DESKTOP
            ? 'Issue Type is missing for work that may have been created in this window. Restore issue types or map GitHub type labels, then reload the source.'
            : 'Issue Type is missing for work that may have been created in this window. Restore issue types, then reload the export.',
      'missing-bug-created': 'A known bug has no Created date. Restore Created dates and reload the source.',
    })[/** @type {string} */ (intake.reason)] || `${intake.numerator} ${intake.numerator === 1 ? 'bug' : 'bugs'} created in this window / ${intake.denominator} delivered item${intake.denominator === 1 ? '' : 's'}. Intake and delivery use separate dates, so this rate can exceed 100%.`;
  }
  if (state.githubProject && result?.reason && history.missing.length) {
    note = note.split('. ')[0] + '. Reload the Project with complete Status history and review the configured stages.';
  }
  if (state.githubRepository) { result = null; note = GITHUB_REPOSITORY_NO_STAGES; }
  const combinedRepositories = /** @type {{kind?: 'repositories'}|null} */ (state.githubRepository)?.kind === 'repositories';
  const githubSource = combinedRepositories ? 'repositories' : state.githubRepository ? 'repository' : 'Project';
  const optionalLimits = combinedRepositories ? /** @type {GithubRepositoriesSource} */ (state.githubRepository).qualityLimits || [] : [];
  /** @param {GithubRepositoryQualityLimit} limit */
  const optionalLimitNote = limit => {
    // A limit names a member of the loaded combined read.
    const member = /** @type {GithubSingleRepositorySource} */ (githubRepositoryMembers(/** @type {GithubRepositorySource} */ (state.githubRepository)).find(entry => entry.id === limit.repositoryId));
    return `${member.nameWithOwner}: ${githubRepositoryQualityLimitNote(limit)}`;
  };
  const optionalLimitNotes = optionalLimits.map(optionalLimitNote).join(' ');
  /** @param {readonly {id: string}[]} records @param {GithubRepositoryQualityLimit['stages'][number]} stage */
  const recordLimitNotes = (records, stage) => {
    const ids = new Set(records.map(record => record.id));
    // A closing pull request can be hosted outside the issue's repository read.
    const memberIds = new Set(selected.filter(row => /** @type {GithubReviewRecord[]|null|undefined} */ (row.github?.closingPrReviews)?.some(record => ids.has(record.id)))
      .map(row => /** @type {Record<string, unknown>} */ (row.github).repositoryId));
    return optionalLimits.filter(limit => memberIds.has(limit.repositoryId) && limit.stages.includes(stage))
      .map(optionalLimitNote).join(' ');
  };
  // The reasons every pull-request signal shares, worded for the signal they block.
  /** @param {string} signal @returns {Record<string, string>} */
  const pullRequestNotes = signal => ({
    'no-selected-issues': 'No work items match the current filters. Clear the work-item filters.',
    'no-merged-pull-requests': 'No merged pull requests in this window. Widen the date window.',
    'no-github-source': state.liveActive
      ? `Closing pull request references are unavailable on a Jira board. Load a GitHub Project or repository to see ${signal}.`
      : IS_DESKTOP
        ? `Closing pull request references are unavailable in this CSV. Load a GitHub Project or repository to see ${signal}.`
        : `Only the desktop app reads the GitHub pull request data needed for ${signal}.`,
    'legacy-inventory': `This saved source has no review-reference inventory. Reload the ${githubSource} to retrieve review evidence.`,
    'unreadable-inventory': `Closing pull request references were unreadable. Restore GitHub installation access and reload the ${githubSource}.`,
    'capped-inventory': 'An item has more than ten closing pull requests. Inspect capped references on GitHub; this list is unavailable while the inventory is incomplete.',
  });
  /** @param {{repository: string, number: number}} record */
  const pullRequestName = record => html`${record.repository}#${String(record.number)}`;
  /** @param {{repository: string, number: number}} record @param {string} evidence */
  const pullRequestEntry = (record, evidence) => html`<li class="quality-review-entry"><span>${pullRequestName(record)}</span><span>${evidence}</span></li>`;
  /** @param {number} count @param {string} noun */
  const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const reviewNote = pullRequestNotes('review rounds')[/** @type {string} */ (reviews.reason)] || 'Each merged closing pull request linked to these work items, dated by its own merge.';
  const reviewEntries = reviews.entries.map((record, index) =>
    pullRequestEntry(record, reviewRoundsEntryText(reviews.evidence[index], githubSource, record.repository)));
  const reviewTip = "Counted from GitHub reviews: each change request by a person other than its author counts once, so two people sending back the same version count twice, and one approved with no changes asked reads 0. Bot reviews, the author's own and change requests later dismissed are left out. A line Review: rounds=<n> at the start of a line in its description, n the times it was sent back, is used instead.";
  let revertNote = ({
    ...pullRequestNotes('reverts'),
    'legacy-reverts': !githubMergedNotRead() ? `This saved source predates revert evidence. Reload the ${githubSource}.`
      : githubStagedReadPhase() === 'reading' ? 'Reverts appear when the merged pull requests are read.' : githubMergedNotReadSentence(githubSource),
    'unreadable-reverts': combinedRepositories
      ? 'References to a closing pull request were unreadable. Reload the repositories later.'
      : `References to a closing pull request were unreadable. Restore GitHub installation access and reload the ${githubSource}.`,
    'capped-reverts': 'A closing pull request has more than fifty references. Inspect them on GitHub; reverts are unavailable while the inventory is incomplete.',
  })[/** @type {string} */ (reverts.reason)] || `${plural(/** @type {number} */ (reverts.count), 'merged revert')} in this window of ${plural(/** @type {number} */ (reverts.merged), 'linked merged pull request')}. A revert counts in the window of its own merge.`;
  if (reverts.reason === 'unreadable-reverts') {
    const limits = recordLimitNotes(qualityMergedRecords(selected, record => record.reverts === null), 'pull-details');
    if (limits) revertNote += ' ' + limits;
  }
  const revertEntries = reverts.targets.map(({ record, reverts: by }) =>
    html`<li class="quality-review-entry"><span>${pullRequestName(record)}</span><span>Reverted by ${by.map((target, i) => html`${i ? ', ' : ''}${pullRequestName(target)}`)}</span></li>`);
  /** @param {string} instant */
  const localTime = instant => new Date(instant).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const ciPhase = githubStagedReadPhase();
  const ciReadOf = `${ci.entries.length - ci.notRead} of ${ci.entries.length} merged pull requests covered by this scan`;
  // A partial scan cannot establish the rate.
  const ciNotReadNote = {
    reading: `CI results read for ${ciReadOf}. The figure appears when all of them are read.`,
    stopped: `You stopped reading CI results with ${ciReadOf} read. Load the ${githubSource} again to read the rest.`,
    'signed-out': `Reading CI results stopped because the GitHub sign-in ended, with ${ciReadOf} read. Connect with GitHub, then load the ${githubSource} again.`,
    failed: `Reading CI results stopped before it finished, with ${ciReadOf} read. Load the ${githubSource} again.`,
    saved: `This Snapshot was saved before CI results finished reading: ${ciReadOf} have a result. Load the ${githubSource} again to read the rest.`,
  }[ciPhase];
  const ciUnplaceable = ci.entries.filter(({ record }) => record.ci?.kind === 'incomplete' && record.ci.unplaceable === true).length;
  const ciRunning = ci.incomplete - ciUnplaceable;
  let ciNote = ({
    ...pullRequestNotes('CI failures before green'),
    'outside-window': 'CI was not read because these pull requests merged outside the 30-day scan window.',
    'legacy-ci': !githubMergedNotRead() ? `This saved source predates check-run and commit-status evidence. Reload the ${githubSource}.`
      : ciPhase === 'reading' ? 'CI results are read after the merged pull requests.' : githubMergedNotReadSentence(githubSource),
    'checks-permission': `The Flowgauge Desktop app has no Checks: read on ${ci.logins?.join(', ')}. Each account owner approves the permission on GitHub, you re-authorise, then reload the ${githubSource}.`,
    'statuses-permission': `The Flowgauge Desktop app has no Commit statuses: read on ${ci.logins?.join(', ')}. Each account owner approves the permission on GitHub, you re-authorise, then reload the ${githubSource}.`,
    'unreadable-checks-permission': `The app could not read its own installations. Re-authorise on GitHub and reload the ${githubSource}.`,
    'no-check-runs': 'No check runs or commit statuses were found on the merged pull requests covered by this scan.',
    'ci-not-read': ciNotReadNote,
    'incomplete-checks': [
      ciRunning && `Check runs or commit statuses had not finished on ${plural(ciRunning, 'merged pull request')} when this was read; reload later.`,
      ciUnplaceable && `CI cannot be judged on ${plural(ciUnplaceable, 'merged pull request')} because a workflow re-run after the merge left check runs that cannot be matched to the attempt that stood at the merge; no action needed.`,
    ].filter(Boolean).join(' '),
    'unreadable-heads': `Check history for ${plural(ci.unread, 'pull request')} could not be read; see each row.`,
    'budget-exhausted': `${combinedRepositories ? 'A GitHub request limit was reached' : "GitHub's hourly request budget ran out"} before check runs and commit statuses for ${plural(ci.unread, 'pull request')} were read. ${state.githubRepository ? `Reload the ${githubSource} after ${localTime(/** @type {string} */ (ci.budgetReset))}.` : `Flowgauge fetches the missing evidence automatically after ${localTime(/** @type {string} */ (ci.budgetReset))} while this Project stays loaded.`}`,
  })[/** @type {string} */ (ci.reason)] || `${ci.numerator} of ${plural(ci.denominator, 'merged pull request')} failed at least once before their first green or never passed`
    + (ci.noChecks ? `; ${ci.noChecks} excluded with no check run or commit status concluded while ready for review` : '')
    + (ciRunning ? `; ${ciRunning} excluded because check runs or commit statuses had not finished when this was read` : '')
    + (ciUnplaceable ? `; ${ciUnplaceable} excluded because a workflow re-run after the merge cannot be matched to the attempt that stood at the merge` : '') + '.';
  if (githubMarker?.ciPermissions?.unreadable === 'repository-budget-stopped') ciNote = GITHUB_REPOSITORY_PERMISSIONS_STOPPED;
  if (optionalLimitNotes) ciNote += ' ' + optionalLimitNotes;
  const ciDefinition = 'Share of merged pull requests where CI failed on at least one commit before it first passed while the pull request was ready for review. A pass while it was still a draft does not count, because a draft cannot be merged, unless that pass was on the commit that was merged.'
    + (ci.fallback ? ' A workflow that failed to start leaves no check run and is not counted, and a re-run of an earlier draft check after the pull request became ready can count as its first pass.' : '');
  const ciTip = 'Any app\'s failed check run or commit status counts; a re-run on one commit counts once. A commit replaced by a force-push, or pushed before the pull request opened, counts if it ended up in it. Not seen: a commit replaced before it opened, a tool reporting only before the merged commit, a force-pushed commit with no GitHub Actions run. Not the DORA change failure rate.';
  // A record without a verdict whose account is not named above was never read under this grant.
  /** @param {QualitySignalFigures['ci']['entries'][number]} entry */
  const ciEvidence = ({ record, actionsMissing }) => {
    const { ci: verdict, repository } = record;
    switch (verdict?.kind) {
      case 'counted':
        if (!verdict.green) return `${plural(verdict.failedHeads, 'failed commit')}, never passed while ready for review`;
        return verdict.failedHeads ? `${plural(verdict.failedHeads, 'failed commit')} before green` : 'green first time';
      case 'nochecks': return 'Unavailable: no check run or commit status concluded while ready for review';
      case 'incomplete': return verdict.unplaceable
        ? 'Unavailable: a workflow re-run after the merge left check runs that cannot be matched to the attempt that stood at the merge, so CI cannot be judged; left out of the figure, no action needed'
        : 'Unavailable: a check run or commit status had not finished when this was read; reload later';
      case 'capped': return recordLimitNotes([record], 'ci')
        ? 'Unavailable: evidence is capped; see the named repository limits'
        : 'Unavailable: more commits, runs, check runs or commit statuses than the read covers; inspect on GitHub';
      case 'forcepushednoactions': return actionsMissing
        ? `Unavailable: history rewritten by a force-push; ask the owner of ${repository.split('/')[0]} to grant Actions: read, re-authorise and reload`
        : 'Unavailable: history rewritten by a force-push and its runs came from another repository; inspect the pull request\'s checks on GitHub';
      case 'forcepushedotherreporter': return 'Unavailable: history rewritten by a force-push with no GitHub Actions run, so another app\'s checks or commit statuses on the overwritten commits cannot be seen; inspect the pull request\'s checks on GitHub';
      case 'notread': return ciPhase === 'reading' ? 'Still reading'
        : `Unavailable: not read ${ciPhase === 'saved' ? 'when this Snapshot was saved' : 'before reading stopped'}; load the ${githubSource} again`;
      case 'budgetexhausted': return state.githubRepository
        ? `Unavailable: ${combinedRepositories ? 'a GitHub request limit was reached' : 'request budget ran out'}; reload the ${githubSource} after ${localTime(verdict.reset)}`
        : `Unavailable: request budget ran out; fetched automatically after ${localTime(verdict.reset)}`;
      default: return 'Unavailable: GitHub\'s answer for this pull request was incomplete or refused; reload later';
    }
  };
  const ciEntries = ci.entries.map(entry => pullRequestEntry(entry.record, ciEvidence(entry)));
  const revertValue = reverts.reason === 'legacy-reverts' && ciPhase === 'reading' && githubMergedNotRead() ? 'Still reading'
    : reverts.reason ? 'Unavailable' : /** @type {number} */ (reverts.count);
  const ciValue = (ci.reason === 'ci-not-read' || (ci.reason === 'legacy-ci' && githubMergedNotRead())) && ciPhase === 'reading'
    ? 'Still reading' : ci.cleanPercent == null ? 'Unavailable' : `${ci.cleanPercent.toFixed(1)}% clean`;
  const intake = figures.intake;
  const bugRateRowNote = bugRate?.numerator != null ? bugRowNote(flow, [...new Set([...intake.bugs, ...context.completed])]) : '';
  if (bugRateRowNote) bugNote += ` ${bugRateRowNote}.`;
  const rates = [
    { id: 'bug-rate', label: 'Bug rate', rate: bugRate, note: bugNote, rowNote: bugRateRowNote, known: intake.bugs, missing: intake.missing,
      total: intake.total, coverage: `${intake.total - intake.missing.length} of ${intake.total} created items have an issue type` },
    { id: 'returned', label: 'Returned', rate: result, note, rowNote: '', known: history.confirmed, missing: history.missing,
      total: context.completed.length, coverage: `${context.completed.length - history.missing.length} of ${context.completed.length} deliveries have complete history` },
  ];
  const evidence = html`<div class="quality-signal" id="review-rounds" data-signal="review-rounds">
    <div class="quality-signal-label">
      Review rounds
      <button class="btn btn-ghost btn-icon info-btn" data-tip="${reviewTip}" type="button" aria-label="About review rounds"></button>
    </div>
    ${reviews.reason ? html`<div class="quality-signal-value">Unavailable</div>` : ''}
    <div class="quality-signal-note">${scope} · ${reviewNote}${githubMarker && reviews.entries.length ? ' Reviewer passes and unavailable counts are excluded from the median and 85th percentile.' : ''}</div>
    ${reviews.reason ? '' : html`<div class="quality-review-list" role="region" aria-label="Merged closing pull request review rounds" tabindex="0"><ul>${reviewEntries}</ul></div>`}
  </div>
  <div class="quality-signal" id="reverts" data-signal="reverts">
    <div class="quality-signal-label">Reverts</div>
    <div class="quality-signal-value">${revertValue}</div>
    <div class="quality-signal-note">${scope} · ${revertNote}</div>
    ${revertEntries.length ? html`<div class="quality-review-list" role="region" aria-label="Reverted merged closing pull requests" tabindex="0"><ul>${revertEntries}</ul></div>` : ''}
  </div>
  <div class="quality-signal" id="ci-failures" data-signal="ci-failures">
    <div class="quality-signal-label">
      CI failures before green
      <button class="btn btn-ghost btn-icon info-btn" data-tip="${ciTip}" type="button" aria-label="About CI failures before green"></button>
    </div>
    <div class="quality-signal-value">${(ci.reason === 'ci-not-read' || (ci.reason === 'legacy-ci' && githubMergedNotRead())) && ciPhase === 'reading' ? 'Still reading' : ci.reason ? 'Unavailable' : `${/** @type {number} */ (ci.percent).toFixed(1)}%`}</div>
    <div class="quality-signal-note">${scope} · ${ciNote}</div>
    <div class="quality-signal-note">${ciDefinition}</div>
    ${githubMarker ? html`<div class="quality-signal-note">New loads read CI only for pull requests merged in the 30 days before the load. Older saved copies may cover more.</div>` : ''}
    ${ciEntries.length ? html`<div class="quality-review-list" role="region" aria-label="Merged pull request CI failures before green" tabindex="0"><ul>${ciEntries}</ul></div>` : ''}
  </div>`;
  return { scope, context, flow, rates, intake, evidence, reviews, reverts, ci, ciValue, revertValue };
}

/** @param {ReturnType<typeof qualitySignalsHtml>} figures @param {string} signal */
function renderPullSummary({ reviews, reverts, ci, ciValue, revertValue }, signal) {
  if (signal === 'review-rounds') {
    const { rounds, entries, median, p85 } = reviews;
    const counts = [0, 0, 0, 0];
    for (const value of rounds) counts[Math.min(3, value)]++;
    const bars = rounds.length ? engineeringBars(counts, `Pull requests with zero, one, two, or three or more rounds: ${counts.join(', ')}`) : '';
    const coverage = entries.length ? `${rounds.length} of ${entries.length} measured` : 'Check selection and coverage';
    renderEngineeringSummary(signal, median == null ? 'Unavailable' : `${median} median`,
      p85 == null ? coverage : `85th percentile ${Number(p85.toFixed(2))} · ${coverage}`, bars);
  } else if (signal === 'ci-failures') {
    const note = ci.failedHeads == null ? '' : `${plural(ci.failedHeads, 'commit')} with failed checks · `;
    renderEngineeringSummary(signal, ciValue, `${note}30-day scan on load`, ci.cleanPercent == null ? '' : engineeringRing(ci.cleanPercent));
  } else {
    const dates = new Map(reverts.targets.flatMap(target => target.reverts.map(revert => /** @type {const} */ ([revert.id, revert.mergedAt]))));
    const days = /** @type {Map<string, number>} */ (new Map());
    for (const date of [...dates.values()].sort()) {
      const day = formatScopeDate(new Date(date));
      days.set(day, (days.get(day) || 0) + 1);
    }
    const recent = [...days].slice(-12);
    const bars = engineeringBars(recent.map(([, value]) => value), `Recent days with reverts: ${recent.map(([day, count]) => `${day}: ${count}`).join(', ')}`);
    renderEngineeringSummary(signal, revertValue, 'Merged reverts · Selected dates', bars);
  }
}

/** @param {ReturnType<typeof qualitySignalsHtml>} figures */
function renderQualitySignals(figures) {
  const home = document.getElementById('engineeringEvidence');
  if (!home) return;
  const template = document.createElement('template');
  setHtml(template, figures.evidence);
  for (const card of template.content.querySelectorAll('.quality-signal')) {
    renderPullSummary(figures, card.id);
    const previous = document.getElementById(card.id);
    if (previous) previous.replaceWith(card);
    else home.append(card);
  }
}

// Staged reads update just the named button and its evidence, wherever the inspector moved it.
/** @param {string} signal */
function renderQualitySignalInPlace(signal) {
  const tile = document.getElementById(signal);
  if (!tile || !document.getElementById('engineeringEvidence')) return;
  const figures = qualitySignalsHtml();
  renderPullSummary(figures, signal);
  const template = document.createElement('template');
  setHtml(template, figures.evidence);
  const next = /** @type {Element} */ (template.content.getElementById(signal));
  const value = tile.querySelector('.quality-signal-value');
  if (value) value.textContent = /** @type {Element} */ (next.querySelector('.quality-signal-value')).textContent;
  const nextNotes = next.querySelectorAll('.quality-signal-note');
  tile.querySelectorAll('.quality-signal-note').forEach((note, i) => { note.textContent = nextNotes[i].textContent; });
  const list = tile.querySelector('.quality-review-list');
  const nextList = next.querySelector('.quality-review-list');
  if (list && nextList) /** @type {Element} */ (list.querySelector('ul')).replaceChildren(.../** @type {Element} */ (nextList.querySelector('ul')).childNodes);
  else if (list) list.remove();
  else if (nextList) tile.append(nextList);
}

/** @typedef {ReturnType<typeof qualitySignalsHtml>['rates'][number]} QualityRateCard */
/** @param {QualityRateCard} card */
function qualityRateValue({ rate }) {
  if (rate && 'partial' in rate) return `≥ ${rate.lowerPercent.toFixed(1)}%`;
  return rate?.percent == null ? 'Unavailable' : `${rate.percent.toFixed(1)}%`;
}

/** @param {QualityRateCard} card @param {string} scope */
function qualityRateTile(card, scope) {
  const { id, label, rate, note, rowNote, missing, total } = card;
  const partial = rate && 'partial' in rate;
  const value = qualityRateValue(card);
  const count = partial ? `${rate.numerator} ${id === 'bug-rate' ? 'opened' : 'returned'} / ${rate.denominator} delivered · ${id === 'bug-rate'
    ? plural(missing.length, 'untyped item') : `${total - missing.length} of ${total} have full history`}${rowNote ? ` · ${rowNote}` : ''}` : note;
  return html`<div class="quality-signal quality-stat-tile clickable" data-signal="${id}">
    <div class="quality-signal-label">
      ${label}
      <button type="button" class="kpi-tile-action" data-kpi-action="${id}" aria-label="${label}, ${value}. ${rowNote ? `${rowNote}. ` : ''}Inspect items"></button>
      ${partial ? html`<button type="button" class="quality-partial" data-kpi-action="${id}" aria-label="Partial ${label} coverage">Partial</button>` : ''}
    </div>
    <div class="engineering-reading">
      <div class="quality-signal-value">${value}</div>
      ${rate?.numerator != null && total ? engineeringRing(100 * (total - missing.length) / total) : ''}
    </div>
    <div class="quality-signal-note"><span class="visually-hidden">${scope} · </span>${count}</div>
  </div>`;
}

/** @param {QualityFigures['flow']} flow */
function qualityClosedPace(flow) {
  return flow.pace == null ? 'Weekly average needs 7 complete days. Widen the window.'
    : `${flow.pace.toFixed(1)} per week · ${flow.days} complete days`;
}

/** @param {NormalizedIssue[]} rows @param {string} [emptyNote] */
function qualityOpenCategories(rows, emptyNote) {
  if (state.githubRepository) return { note: 'Current backlog · all dates', track: '' };
  const counts = new Map();
  for (const row of rows) {
    const category = effectiveStatusCategory(row) || 'unknown';
    counts.set(category, (counts.get(category) || 0) + 1);
  }
  const categories = ['todo', 'active', 'wait', 'done', 'abandoned', 'unknown'].filter(category => counts.has(category));
  const note = categories.map(category => `${counts.get(category)} ${category === 'todo' ? 'to do' : category === 'wait' ? 'waiting' : category}`).join(' · ');
  const track = note ? html`<span class="quality-backlog-track" aria-hidden="true">
    ${categories.map(category => html`<span data-cat="${category}" style="flex:${counts.get(category)}"></span>`)}
  </span>` : '';
  return { note: note || emptyNote || 'No open bugs across all dates', track };
}

function renderQualityKPIs() {
  const stats = document.getElementById('bugCardStats');
  const snapshot = document.getElementById('bugCardSnapshot');
  const body = document.getElementById('bugCardBody');
  const scope = document.getElementById('qualityScope');
  if (!stats || !body || !snapshot || !scope) return;
  const figures = qualitySignalsHtml();
  const { flow, context, rates } = figures;
  renderQualitySignals(figures);
  scope.textContent = `${figures.scope} · ${context.completed.length} ${context.reason ? 'confirmed ' : ''}delivered`;
  const coverage = /** @type {HTMLElement} */ (scope.nextElementSibling);
  const gaps = rates.filter(card => card.rate?.percent == null).length;
  coverage.textContent = gaps ? `Data coverage · ${plural(gaps, 'gap')}` : 'Data coverage';

  // Both the focused control and the inspector opener may be replaced on refresh.
  /** @param {Element|null} control */
  const capture = control => {
    const tile = control?.closest('.quality-stat-tile');
    if (!tile || !stats.contains(tile)) return null;
    return { index: Array.from(stats.children).indexOf(tile), info: control?.matches('.info-btn'), badge: control?.matches('.quality-partial') };
  };
  const active = document.activeElement;
  const focus = capture(tooltipSystem.popover?.contains(active) ? tooltipSystem.currentTrigger : active);
  const opener = capture(/** @type {Element|null} */ (state._panelReturnFocus));
  if (stats.contains(tooltipSystem.currentTrigger)) tooltipSystem.unpin();

  const open = getOpenBugs();
  const categories = qualityOpenCategories(open, noOpenBugsNote(flow));
  const recent = flow.weeks.slice(-12);
  const trend = recent.map(week => week.closed.length);
  const openTip = 'Bugs unresolved right now, no matter when they were filed. The date filter deliberately doesn’t apply (an open bug is still open today); other filters do.';
  const closedTip = 'Bugs closed within the date window, using the same completion rule as the rest of the dashboard. Ignores the Issue Type filter, like the whole bug cluster.';
  const openRowNote = bugRowNote(flow, open, true);
  const closedRowNote = bugRowNote(flow, flow.closed);
  setHtml(stats, html`
    <div class="quality-stat-tile tile-open clickable">
      <div class="quality-stat-label">
        <span>Open bugs now</span>
        <button class="kpi-tile-action" type="button" data-kpi-action="open-bugs-list" aria-label="Open bugs now, ${open.length}. ${openRowNote ? `${openRowNote}. ` : ''}Inspect items"></button>
        <button class="btn btn-ghost btn-icon info-btn" data-tip="${openTip}" type="button" aria-label="What is Open bugs"></button>
      </div>
      <div class="engineering-reading">
        <div class="quality-stat-value">${open.length}</div>
        ${categories.track}
      </div>
      <div class="quality-signal-note">${[categories.note, openRowNote].filter(Boolean).join(' · ')}</div>
    </div>
    <div class="quality-stat-tile tile-closed clickable">
      <div class="quality-stat-label">
        <span>Bugs closed</span>
        <button class="kpi-tile-action" type="button" data-kpi-action="open-closed-bugs-list" aria-label="Bugs closed in the window, ${flow.closed.length}. ${closedRowNote ? `${closedRowNote}. ` : ''}Inspect items"></button>
        <button class="btn btn-ghost btn-icon info-btn" data-tip="${closedTip}" type="button" aria-label="What is Closed bugs"></button>
      </div>
      <div class="engineering-reading">
        <div class="quality-stat-value">${flow.closed.length}</div>
        ${engineeringBars(trend, `Recent weekly closures: ${trend.join(', ')}`, recent.map(week => week.partial))}
      </div>
      <div class="quality-signal-note">${[qualityClosedPace(flow), closedRowNote].filter(Boolean).join(' · ')}</div>
    </div>
    ${rates.map(card => qualityRateTile(card, figures.scope))}
  `);
  /** @param {NonNullable<ReturnType<typeof capture>>} target */
  const replacement = target => {
    const tile = stats.children[target.index];
    return /** @type {HTMLElement} */ (tile.querySelector(target.info ? '.info-btn' : target.badge ? '.quality-partial' : '.kpi-tile-action')
      || tile.querySelector('.kpi-tile-action'));
  };
  if (opener) state._panelReturnFocus = replacement(opener);
  if (focus) replacement(focus).focus({ preventScroll: true });

  if (state.githubRepository || !snapshot.querySelector('canvas')) {
    destroyChart('bugStatus');
    setHtml(snapshot, bugSnapshotInnerHTML());
  }
  if (flow.bugCount <= 3) {
    destroyChart('bugs');
    setHtml(body, html`<p class="card-empty"><strong>Bug tracking gap.</strong> Only ${plural(flow.bugCount, 'bug')} found in this data, too few to chart, so a low count here reflects how bugs are logged, not quality. Log defects with the type Bug, Defect or Incident to see them here.${flow.keylessBugs.length ? ` ${bugKeyGap(flow)}` : ''}</p>`);
  } else if (!body.querySelector('canvas')) setHtml(body, bugFlowInnerHTML());
  return flow;
}
