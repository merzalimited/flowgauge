// The advisory registry shares missing-data detection between the banner and notifications tray.
// It describes the full dataset, not filters.
// Rows cover source-format changes; category-map and GitHub source identity can change independently.
// The registry declares those identities so stage edits and source changes invalidate the result.

// Status totals cannot distinguish the initial queue from later parking. A usable To Do
// total evidences the limitation, never which items returned or whether their totals are right.
/**
 * @param {readonly DurationIssue[]} rows
 * @param {'snapshot'|'transitions'} inputFormat
 * @param {DurationWorkflowConfig} workflowConfig
 * @returns {string}
 */
function snapshotCommitmentCaveat(rows, inputFormat, workflowConfig) {
  if (inputFormat === 'transitions') return '';
  const subtractsTodo = rows.some(row => !timeInStatusDefectWithConfig(row, 'todo', workflowConfig)
    && sumTimeInStatusByCategoryWithConfig(row, 'todo', workflowConfig) > 0);
  if (!subtractsTodo) return '';
  return "Ordinary CSV imports record per-status totals, so Flowgauge cannot separate time in To Do before work started from later returns. Cycle Time and Work Item Age can read too short when work was parked after starting, and currently parked items may be absent from Aging. These totals cannot identify which items returned. Use the desktop Jira connection or a Status Transition CSV with the item's work-start history.";
}

/** @returns {MissingDataAdvisory|null} */
function computeMissingDataAdvisory() {
  // GitHub sources: every word of this banner is Jira's — the [CHART] Time in Status
  // column, the re-export fix, the optional-field explanation — and a GitHub
  // read has none of those things. The github-read-disclosure banner is this source's standing
  // account of what the read measures instead. Read INLINE (never behind a helper): the
  // contract test scans this function's SOURCE TEXT for the state slices it reads, so a
  // hidden read would be a silently undeclared memo key. Declared in the entry's memoInputs.
  if (state.githubProject || state.githubRepository) return null;
  // When the headers weren't recognised at all (non-English / non-Jira export),
  // the header-recognition banner owns the whole "we couldn't read this" story.
  // Claiming individual metrics are merely "limited" on top would be noise, and the
  // missing-Issue-Type fallback below would actively mislead — suppress entirely.
  if (computeAdvisory('header-recognition')) return null;
  /** @type {MissingDataAdvisory['findings']} */
  const findings = [];   // [{ missing, affected, fix }]
  /** @type {MissingDataAdvisory['fallbacks']} */
  const fallbacks = [];  // [{ message, affects }]: the measures the message itself names

  // Banner describes the SHAPE of the underlying CSV, not the current filter
  // view \u2014 so we read state.rows directly here. Otherwise a narrow date / type
  // filter could collapse the local cohort enough to fire a misleading "your
  // CSV is missing the field" message even when the field is fully present.
  // "Completed in dataset" = any row whose EFFECTIVE status category is Done and
  // that has both a created date and a usable completion date — read from
  // state.rows directly (regardless of the current filter view, per the rationale
  // above). It is NOT getCompleted(): no acceptance-rule / abandonment gating here,
  // just the raw "could this item contribute a Cycle Time?" cohort for the gate below.
  const completedInDataset = state.rows.filter(r => {
    return effectiveStatusCategory(r) === 'done' && r.created && getCompletionDate(r);
  });

  // --- Condition 1: TiS availability (against full dataset) ---
  const tisRowsTotal = state.rows.filter(r => r.timeInStatus && Object.keys(r.timeInStatus).length > 0).length;
  const tisAbsent = tisRowsTotal === 0;
  // Count completed-in-dataset items that would have a computable Cycle Time
  // (i.e. have TiS data). We don't call getCycleTime here because the function
  // operates on row.timeInStatus directly \u2014 presence is enough for the gate.
  const completedWithTis = completedInDataset.filter(r => r.timeInStatus && Object.keys(r.timeInStatus).length > 0).length;
  const datasetAvailability = completedInDataset.length > 0
    ? completedWithTis / completedInDataset.length
    : 0;
  // Only fire when there's *some* completed cohort to evaluate against \u2014 an
  // empty dataset or a "no completed items yet" CSV shouldn't claim TiS is
  // missing as a percentage of zero.
  // Transition imports compute Cycle/Wait/Active/Flow-Efficiency from the timeline,
  // not from [CHART] Time in Status — so its absence is expected, not a limitation.
  // Skip this finding entirely for that format (don't claim the metrics are broken).
  // Defense-in-depth: normalizeRows mirrors the timeline onto row.timeInStatus for
  // transitions, so datasetAvailability ALSO reads full and would suppress this finding
  // on its own — but keep this explicit guard. It documents intent, protects pathological
  // transition data (a completed item with no trackable interval → empty timeInStatus →
  // low coverage), and survives a revert of that seam population. (Isolated by the
  // "inputFormat guard suppresses … at low TiS coverage" test.)
  // Condition 1 fires for snapshot/[CHART] imports only (transitions compute cycle
  // from the timeline). Two sub-cases share one finding shape:
  //   * the standard >=5-completed coverage gate (absolute copy when TiS is wholly
  //     absent, percentage copy when present-but-sparse), and
  //   * a TINY no-TiS board (1-4 completed) \u2014 the >=5 gate would otherwise stay
  //     silent, so the page never gives the "everything else still works"
  //     reassurance the cycle card alone can't. Emit the absolute (field-absent) copy.
  const tisAbsentFix = html`This field is optional, and some Jira sites do not include it in their exports. If an "Export Excel CSV (all fields)" export still lacks it, load a <em>Status Transition</em> export instead: it records each status change, so Cycle Time can be computed from when work started. Lead Time, Throughput, WIP, and bug cadence keep working without this field.`;
  /** @param {SafeHtml} fix */
  const pushTisFinding = (fix) => findings.push({
    missing: '[CHART] Time in Status',
    affected: 'Cycle Time (unavailable), Wait Time (unavailable), Flow Efficiency (unavailable), Aging WIP (calendar age only, not active age)',
    fix,
  });
  if (state.inputFormat !== 'transitions') {
    if (completedInDataset.length >= 5 && datasetAvailability < CYCLE_TIME_AVAILABILITY_THRESHOLD) {
      pushTisFinding(tisAbsent
        ? tisAbsentFix
        : html`The field exists in this export but is populated on only ${Math.round(datasetAvailability * 100)}% of completed items, below the ${Math.round(CYCLE_TIME_AVAILABILITY_THRESHOLD * 100)}% threshold the dashboard needs for a representative number. Re-exporting with all fields selected usually fixes this.`);
    } else if (tisAbsent && completedInDataset.length >= 1 && completedInDataset.length < 5) {
      pushTisFinding(tisAbsentFix);
    }
  }

  const commitmentCaveat = snapshotCommitmentCaveat(state.rows, state.inputFormat, { statusCategoriesById: state.statusCategoriesById });
  if (commitmentCaveat) {
    fallbacks.push({ message: html`${commitmentCaveat}`, affects: ['cycle-time', 'work-item-age'] });
  }

  // --- Condition 2: Resolved hygiene (against full dataset) ---
  // SNAPSHOT-ONLY: the "fall back to Status Category Changed" wording describes
  // the snapshot completion rule. On a transition import completion is timeline-derived
  // (getCompletionDate reads row.flow), so that wording would be inaccurate — gate it
  // out, mirroring Condition 1's transition guard.
  const withResolved = completedInDataset.filter(r => r.resolved).length;
  if (state.inputFormat !== 'transitions' && completedInDataset.length >= 5 && withResolved / completedInDataset.length < RESOLVED_HYGIENE_THRESHOLD) {
    const pct = Math.round((withResolved / completedInDataset.length) * 100);
    fallbacks.push({
      message: html`<strong>Resolved</strong> is populated on only ${pct}% of completed items. Throughput and Lead Time fall back to <strong>Status Category Changed</strong> for the rest \u2014 correct behaviour, but your numbers may differ slightly from what you'd compute by hand against just the Resolved-set rows.`,
      affects: ['throughput', 'lead-time'],
    });
  }

  // --- Condition 3: ambiguous / conflicting numeric slash dates (M/d vs d/M) ---
  // detectSlashDateOrder resolved the order where it could; surface the cases it had
  // to guess on so a silently-shifted date column doesn't masquerade as real data.
  if (state.slashDateDetection === 'ambiguous') {
    // Name the order actually in effect (state.slashDateOrder), not a hard-coded
    // "US month-first" \u2014 after the user flips the toggle to day-first the banner
    // must not keep claiming month-first, contradicting the active button.
    const orderLabel = state.slashDateOrder === 'dmy' ? 'day-first' : 'US month-first';
    fallbacks.push({
      message: html`Numeric dates like <strong>05/06/2025</strong> are ambiguous (day/month vs month/day) and were read as <strong>${orderLabel}</strong>. If throughput or lead times look shifted, switch the reading with the buttons \u2014 or re-export with Jira's default <strong>dd/MMM/yy</strong> date format.`,
      affects: ['throughput', 'lead-time'],
    });
  } else if (state.slashDateDetection === 'conflicting') {
    fallbacks.push({
      message: html`Some numeric dates look day-first and others month-first \u2014 this export may be inconsistent, so a few rows could be misparsed or dropped. Pick which way to read them with the buttons, or re-export with Jira's default <strong>dd/MMM/yy</strong> date format to remove the ambiguity.`,
      affects: ['throughput', 'lead-time'],
    });
  }

  // --- No Issue Type column (the Jira Cloud for Sheets transition export has none) ---
  // Keyed on empty type across the WHOLE dataset (not on inputFormat), so it also covers
  // a snapshot that lacks the column. Disclosure only — no metric changes; the live pull
  // includes Issue Type (jiraIssueToCsvRow), so it never fires on the desktop path.
  if (state.rows.length > 0 && state.rows.every(r => !r.type)) {
    fallbacks.push({
      message: html`<strong>Issue Type</strong> isn’t in this export, so the by-type breakdown and filter aren’t available. The desktop live connection includes it.`,
      affects: [],
    });
  }

  return (findings.length === 0 && fallbacks.length === 0) ? null : { findings, fallbacks };
}

// GITHUB PROJECT path ONLY: how the items with no Issue Type in GitHub fare under the
// effective type set under githubLabelTypeSet's active policy and label mapping. An untyped
// item is placed by exactly one type, else counted as
// carrying no recognised label or conflicting types. `labels` lists each distinct label on the
// untyped items (keyed as the mapping keys them, shown in the casing it first appears with) by
// item count, then label;
// `typeNames` are the type names a reader may choose from. Tallies are Maps, so a label named
// `constructor` counts as itself.
/** @param {readonly NormalizedIssue[]} rows @param {ReadonlyMap<string, string>|null} mapping @returns {GithubTypePlacement} */
function computeGithubTypePlacement(rows, mapping) {
  const placement = { untyped: 0, placedByLabel: 0, unrecognised: 0, conflicting: 0 };
  /** @type {Map<string, {label: string, key: string, count: number}>} */
  const labels = new Map();
  const typeNames = new Set(GITHUB_LABEL_TYPES.values());
  for (const r of rows) {
    const native = r._raw['Issue Type'] || r._raw['Type'];
    if (native) { typeNames.add(native); continue; }
    placement.untyped++;
    const types = githubLabelTypeSet(r.labels, mapping).size;
    if (types === 1) placement.placedByLabel++;
    else if (types === 0) placement.unrecognised++;
    else placement.conflicting++;
    const onItem = new Set();
    for (const label of r.labels) {
      const key = label.toLowerCase();
      if (onItem.has(key)) continue;
      onItem.add(key);
      const tally = labels.get(key);
      if (tally) tally.count++;
      else labels.set(key, { label, key, count: 1 });
    }
  }
  if (mapping) mapping.forEach(type => { if (type.toLowerCase() !== '(none)') typeNames.add(type); });
  const listed = [...labels.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .map(({ label, key, count }) => {
      typeNames.add(githubLabelTypeOf(label, null));
      return { label, key, count, type: githubLabelTypeOf(label, mapping) };
    });
  typeNames.delete('');
  return { ...placement, labels: listed, typeNames: [...typeNames].sort((a, b) => a.localeCompare(b)) };
}

// GITHUB PROJECT path ONLY: the fields the loaded Project could not give us, as
// ordered [{ field, count, reason }]. Every field but Issue Type is the adapter's own counted,
// validated and worded record (githubProjectToSnapshot / GITHUB_MISSING_FIELDS,
// 00-saved-github.js), never re-derived from state.rows: the items a field is missing from
// include ones that have no row. Issue Type is the one gap the reader can close, by mapping
// labels, so it is counted from the rows under the mapping in force and carries no reason: its
// banner line is worded from the placement. An Issue Type entry on a record stored by an
// earlier build is ignored.
/** @param {GithubTypePlacement} placement @returns {GithubShownMissingField[]} */
function githubShownMissingFields(placement) {
  /** @type {GithubShownMissingField[]} */
  // Only the Project path calls this (computeGithubMissingFieldsAdvisory and computeGithubReadDisclosure guard it).
  const fields = /** @type {GithubProjectSource} */ (state.githubProject).missingFields.filter(m => m.field !== 'Issue Type');
  const unplaced = placement.unrecognised + placement.conflicting;
  if (unplaced > 0) fields.push({ field: 'Issue Type', count: unplaced });
  return fields;
}

// GITHUB PROJECT path ONLY: the fields shown as unavailable and the label placement they
// were counted from, or null when nothing is missing and on every other source.
/** @returns {{fields: GithubShownMissingField[], placement: GithubTypePlacement}|null} */
function computeGithubMissingFieldsAdvisory() {
  if (!state.githubProject) return null;
  const placement = computeGithubTypePlacement(state.rows, state.githubLabelTypes ? state.githubLabelTypes.map : null);
  const fields = githubShownMissingFields(placement);
  return fields.length > 0 ? { fields, placement } : null;
}

// Repository inventories disclose source limits, native outcomes and label placement.
// Projects also disclose adapter history and counts that depend on the current mapping.
/** @returns {GithubRepositoryReadDisclosure|GithubProjectReadDisclosure|null} */
function computeGithubReadDisclosure() {
  if (!state.githubProject && !state.githubRepository) return null;
  const placement = computeGithubTypePlacement(state.rows, state.githubLabelTypes ? state.githubLabelTypes.map : null);
  /** @type {Map<string, number>} */
  const causeCounts = new Map(Object.values(GITHUB_CANCELLATION_CAUSES).map(cause => [cause, 0]));
  for (const row of state.rows) {
    const cause = githubCancellationReason(row);
    if (cause === null) continue;
    // Every cause githubCancellationReason returns is a GITHUB_CANCELLATION_CAUSES value, seeded above.
    causeCounts.set(cause, /** @type {number} */ (causeCounts.get(cause)) + 1);
  }
  if (state.githubRepository) return {
    // `kind` exists only on the multi-repository source; a single-repository source reads undefined.
    repository: true, combined: /** @type {{kind?: 'repositories'}} */ (state.githubRepository).kind === 'repositories', cards: state.rows.length, placement,
    members: githubRepositoryMembers(state.githubRepository).map(member => {
      // A repository read normalizes only GitHub rows carrying their repository id.
      const rows = /** @type {GithubRepositoryReadRow[]} */ (state.rows).filter(row => row.github.repositoryId === member.id);
      // The filter keeps only records with a merge date, which is what QualityMergedRecord states.
      const reviews = /** @type {QualityMergedRecord[]} */ ([...new Map(rows.flatMap(row => row.github.closingPrReviews || []).filter(record => record.mergedAt !== null).map(record => [record.id, record])).values()]);
      // The array is widened so a missing ci kind (undefined when the optional ci is absent) passes includes().
      const unreadableReviews = reviews.filter(record => record.ci === null || /** @type {(string|undefined)[]} */ (['unreadable', 'forcepushednoactions', 'forcepushedotherreporter']).includes(record.ci?.kind));
      const ci = qualityCiPermissionAssessment(unreadableReviews, member.ciPermissions);
      const ciPermissionReason = /** @type {(string|null)[]} */ (['checks-permission', 'statuses-permission', 'unreadable-checks-permission']).includes(ci.reason)
        ? /** @type {GithubRepositoryReadDisclosureMember['ciPermissionReason']} */ (ci.reason)  // the includes() above admits exactly these three
        : ci.entries.some(({ record, actionsMissing }) => record.ci?.kind === 'forcepushednoactions' && actionsMissing)
          ? 'actions-permission' : null;
      return {
        nameWithOwner: member.nameWithOwner, mergedPullRequests: member.mergedPullRequests,
        // The closure loses the narrowing above; qualityLimits exists only where kind is 'repositories'.
        qualityLimit: /** @type {{kind?: 'repositories'}} */ (state.githubRepository).kind === 'repositories'
          ? /** @type {GithubRepositoriesSource} */ (state.githubRepository).qualityLimits?.find(limit => limit.repositoryId === member.id) : undefined,
        permissionsStopped: member.ciPermissions.unreadable === 'repository-budget-stopped',
        ciPermissionReason,
        unreadableClosingPrs: rows.filter(row => row.github.closingPrsUnreadable).length,
        closingPrsCapped: rows.filter(row => row.github.closingPrsCapped).length,
        unreadableRevertRefs: githubUnreadableRevertRefs(rows), revertRefsCapped: githubCappedRevertRefs(rows),
        ciUnreadable: unreadableReviews.length,
        ciCapped: reviews.filter(record => record.ci?.kind === 'capped').length,
        ciIncomplete: reviews.filter(record => record.ci?.kind === 'incomplete' && !record.ci.unplaceable).length,
        ciUnplaceable: reviews.filter(record => record.ci?.kind === 'incomplete' && record.ci.unplaceable === true).length,
        ciBudgetExhausted: reviews.filter(record => record.ci?.kind === 'budgetexhausted').length,
        ciNotRead: reviews.filter(record => record.ci?.kind === 'notread').length,
        ciBudgetReset: member.ciBudgetReset,
      };
    }),
    unaccountedClosed: githubUnaccountedClosedCount(),
    notDelivered: Array.from(causeCounts, ([cause, count]) => ({ cause, count })).filter(item => item.count > 0),
  };
  // Past the repository return, the guard above leaves only the Project source.
  const continuation = /** @type {GithubProjectSource} */ (state.githubProject).continuation;
  // Read only inside the `continuation ?` branch below, where the attachment exists.
  const attachment = /** @type {GithubContinuation} */ (continuation?.attachment);
  return {
    ...(continuation ? { continuation: {
      sourceTitle: attachment.source.title, sourceOwner: attachment.source.owner, sourceNumber: attachment.source.number,
      targetTitle: attachment.target.title, targetOwner: attachment.target.owner, targetNumber: attachment.target.number,
      boundaryAt: attachment.boundaryAt,
      originalMoves: attachment.source.items.reduce((total, item) => total + item.issue.statusEvents.length, 0),
      laterMoves: continuation.targetEvidence.items.reduce((total, item) => total + item.issue.statusEvents
        .filter(event => Date.parse(event.createdAt) > Date.parse(attachment.boundaryAt)).length, 0),
    } } : {}),
    // Reached only on the Project source (the repository return above).
    cards: state.rows.length, ...(/** @type {GithubProjectSource} */ (state.githubProject)).history, ...computeGithubHistoryDisclosures(state.rows),
    ...githubAddedClosedCounts(state.rows),
    placement, shownFields: githubShownMissingFields(placement),
    notDelivered: Array.from(causeCounts, ([cause, count]) => ({ cause, count }))
      .filter(item => item.count > 0),
  };
}

// The history cross-checks that need the current Status mapping, so a stage-editor re-map
// recounts them. They never alter a completion date; they only disclose where the Done move and
// the repository disagree. Done move = the engine's accepted first entry into a Done-mapped Status
// (computeTransitionFlow, 04-csv-parsing.js), including null when no supported move exists.
/** @param {readonly NormalizedIssue[]} rows */
function computeGithubHistoryDisclosures(rows) {
  const counts = { closedWithoutDoneMove: 0, openInDone: 0, closeDisagreement: 0, prMergeDisagreement: 0 };
  /** @param {number} a @param {FlowTimestamp} b */
  const apart = (a, b) => b != null && Math.abs(a - /** @type {number} */ (_toMs(b))) > MS_PER_DAY;  // _toMs reads a number for any non-null timestamp
  for (const r of rows) {
    if (!isGithubRow(r) || !isCompleted(r) || r.github.unrecordedStatus) continue;
    const doneMs = r.flow?.firstDoneMs;
    if (r.github.state === 'OPEN') counts.openInDone++;
    if (doneMs == null) { counts.closedWithoutDoneMove++; continue; }
    if (apart(doneMs, r.resolved)) counts.closeDisagreement++;
    // The GitHub row's metadata is stored in the GithubQualityMetadata shape, where closingPrMergedAt is string or null.
    if (apart(doneMs, /** @type {GithubQualityMetadata['closingPrMergedAt']} */ (r.github.closingPrMergedAt))) counts.prMergeDisagreement++;
  }
  return counts;
}

// CLOSED cards with no recognized delivery or not-delivered outcome, or no usable delivery
// date. Shared resolvers keep this count aligned with the cohorts. An unreadable state is
// never called CLOSED; the missing-fields advisory reports it instead.
/** @returns {number} */
function githubUnaccountedClosedCount() {
  return state.rows.filter(r =>
    isGithubRow(r) && r.github.state === 'CLOSED' && !isCompleted(r) && !isCancelled(r)).length;
}

// Cards added to the Project after their issue closed, split by what the dashboard did with each:
// delivered, discarded, or counted in neither. Mirrors githubStatusTransitions (00-saved-github.js):
// a CLOSED issue with no usable timeline has a non-blank Status or an addedClosed marker for a
// recorded placement subsequently cleared. Asks the shared
// resolvers (05-filtering.js) so each clause names the cohort the card actually counts in. Such a
// card never crossed commitment, so a cancelled one is always discarded, never abandoned.
/** @param {readonly NormalizedIssue[]} rows */
function githubAddedClosedCounts(rows) {
  const counts = { addedClosedDelivered: 0, addedClosedDiscarded: 0, addedClosedUnaccounted: 0 };
  for (const r of rows) {
    if (!isGithubAddedClosed(r)) continue;
    if (isCompleted(r)) counts.addedClosedDelivered++;
    else if (isDiscarded(r)) counts.addedClosedDiscarded++;
    else if (!isCancelled(r)) counts.addedClosedUnaccounted++;
  }
  return counts;
}

