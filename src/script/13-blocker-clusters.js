// One cluster row for both blocker cards. data-cluster-kind / data-cluster-key on each row
// carries the click target; the delegate in 25-init.js reads them. EVERY user-derived value
// (key, label) is interpolated into html`` here, the single escaping path for cluster rows (shared
// with the blocked-episodes card). meta is
// caller-built text or markup; figures are [name, value] pairs rendered on a second line; bar sizes
// the fill (defaults to count); chipNoun pluralises the hover chip ("item" or "episode").
/**
 * @param {string} kind @param {string} key @param {string} label @param {number} count @param {number} max @param {string} meta
 * @param {{chipNoun?: string, bar?: number, figures?: [string, string][], escalation?: boolean, disabled?: boolean}} [opts]
 */
function blockerClusterRowHtml(kind, key, label, count, max, meta, opts = {}) {
  // Compute the pluralised count label ONCE so the chip (data-chip) and the hidden noun a
  // screen reader hears after the count can never drift apart \u2014 that drift is the "1 items"
  // class of bug. The row has no aria-label: its name is its visible content, label first.
  const chipLabel = plural(count, opts.chipNoun || 'item');
  const countNoun = chipLabel.slice(String(count).length);
  const bar = opts.bar != null ? opts.bar : count;
  const figures = (opts.figures || []).map(([name, value]) =>
    html`<span><strong>${String(value)}</strong>${name}</span>`);
  return html`
    <button class="blocker-cluster-row${opts.escalation ? ' escalation' : ''}"
            type="button"
            data-cluster-kind="${kind}"
            data-cluster-key="${key}"
            data-chip="${chipLabel}"
            ${opts.disabled ? 'disabled' : ''}>
      <div>
        <div class="blocker-cluster-row-label">${label}</div>
        ${meta ? html`<div class="blocker-cluster-row-meta">${meta}</div>` : ''}
      </div>
      <div class="blocker-cluster-row-bar">
        <div class="blocker-cluster-row-bar-fill" style="width:${(bar / max) * 100}%"></div>
      </div>
      <div class="blocker-cluster-row-count">${count}</div><span class="visually-hidden">${countNoun}</span>
      ${figures.length ? html`<div class="blocker-cluster-row-figures">${figures}</div>` : ''}
    </button>
  `;
}

// ============================================================================
// BLOCKER CLUSTERS
// ============================================================================
// Three-tier diagnostic view of currently-flagged WIP. Each tier lights up
// independently based on what the data supports:
//
//   Age buckets       — always available (uses r.created)
//   By current status — needs r.statusCategoryChanged so we can compute time in status
//   By label          — needs items to have labels; otherwise we render a
//                       coaching note inviting the user to add cause labels.
//
// Each cluster row is clickable and drills into the per-bucket subset via
// openBlockedItemsPanel(opts).
function renderBlockerClusters() {
  const body  = document.getElementById('blockerClusterBody');
  const stats = document.getElementById('blockerClusterStats');
  if (!body) return;
  const now = new Date();
  const flagged = flaggedWipRows(state.filtered);

  // Empty state — same chrome as the rest of the Risk tab's empty messages.
  // We still keep the card visible so the user knows the metric exists; it
  // just announces "nothing to cluster here".
  if (stats) stats.textContent = flagged.length > 0 ? plural(flagged.length, (state.githubProject || state.githubRepository) ? 'blocked item' : 'flagged item') : '';
  if (flagged.length === 0) {
    setHtml(body, (state.githubProject || state.githubRepository)
      ? html`<p class="card-empty">${state.rows.some(r => r.flagged)
        ? flaggedWipRows(state.rows).length
          ? html`<strong>No selected OPEN issues are blocked.</strong> Widen the filters to inspect other issues.`
          : html`<strong>No OPEN issues carry the blocked label.</strong> Closed issues that carry it are left out. If an open issue is blocked, label it to see it here.`
        : 'Add a blocked label to an issue to mark it blocked.'}</p>`
      : html`<p class="card-empty"><strong>No work in progress is flagged.</strong> Items appear here while they carry the Jira <em>Impediment</em> flag. If you expected some, widen the filters or check the flag in Jira.</p>`);
    return;
  }

  // --- Section 1: by age bucket -----------------------------------------
  // Default boundaries from state.blockerAgeBuckets (Tweakable).
  // Each boundary is "max days for this bucket"; the final entry is open-ended.
  // 14+ inherits the escalation class so the row reads as a standing alarm.
  const buckets = /** @type {number[]} */ (state.blockerAgeBuckets || [3, 7, 14]);
  /** @type {{label: string, min: number, max: number, items: NormalizedIssue[], escalation: boolean}[]} */
  const ageBuckets = [];
  let lower = 0;
  buckets.forEach(b => {
    ageBuckets.push({
      label: `${lower === 0 ? '<' : lower + '\u2013'}${b} days`,
      min: lower, max: b,
      items: [],
      escalation: false,
    });
    lower = b;
  });
  ageBuckets.push({
    label: `${lower}+ days`,
    min: lower, max: Infinity,
    items: [],
    escalation: true,
  });
  // Items we can't place by age: a missing `created`, or a FUTURE `created`
  // (clock-skew / mis-dated export) whose negative age matches no bucket — bucket[0].min
  // is 0, so the `find` below already drops a negative age. COUNT those here instead of
  // silently dropping them, then reconcile the shortfall to the headline flagged count
  // in the section note (no silent narrowing). We deliberately do NOT clamp a future date
  // into the freshest bucket — that would assert an age we don't believe; the dataset-wide
  // export-recency advisory (16e) already flags future-dated exports.
  let ageUndateable = 0;
  flagged.forEach(r => {
    if (!r.created) { ageUndateable++; return; }
    const ageDays = (+now - +r.created) / MS_PER_DAY;
    const target = ageBuckets.find(b => ageDays >= b.min && ageDays < b.max);
    if (target) target.items.push(r);
    else ageUndateable++;            // ageDays < 0 (future-dated): matches no bucket — count, don't drop
  });
  const ageMax = Math.max(1, ...ageBuckets.map(b => b.items.length));

  // --- Section 2: by current status (defensive on data presence) --------
  // Group by r.status (the literal current status string). Time in status prefers
  // the true per-status entry from row.flow (transition imports); falls back to
  // r.statusCategoryChanged — the entry into the current CATEGORY — on a snapshot,
  // where no per-status timeline exists.
  // Per-status entry from row.flow (category-entry from statusCategoryChanged
  // mis-dates same-category moves); snapshot falls back to the category figure. Single-sourced
  // via timeInCurrentStageDays (04-csv-parsing) so this card and the blocked-items
  // panel badge can't drift.
  /** @type {Map<string, NormalizedIssue[]>} */
  const byStatus = new Map();
  flagged.forEach(r => {
    const s = r.status || '(unknown)';
    if (!byStatus.has(s)) byStatus.set(s, []);
    /** @type {NormalizedIssue[]} */ (byStatus.get(s)).push(r);
  });
  // Row-level precision: a status group claims per-status wording ("in this status") ONLY
  // when EVERY contributing item has a flow timeline; a mixed group (any category-fallback
  // row) shows the honest "in this stage" instead. A global
  // `.some` would over-claim precision for an all-fallback group on a mixed-format dataset.
  const statusRows = [...byStatus.entries()].map(([status, items]) => {
    const timeInStatusDays = /** @type {number[]} */ (items
      .map(r => timeInCurrentStageDays(r, now))
      .filter(d => d != null && d >= 0));
    const avgTimeInStatus = timeInStatusDays.length ? mean(timeInStatusDays) : null;
    const rowPerStatusTiming = items.every(hasPerStatusTiming);
    return { status, items, avgTimeInStatus, rowPerStatusTiming };
  }).sort((a, b) => b.items.length - a.items.length);
  // Section title takes the weakest precision shown (conservative): "status" only if every
  // group with a value is per-status, else the honest "stage".
  const allPerStatusTiming = statusRows.every(r => r.avgTimeInStatus == null || r.rowPerStatusTiming);
  const statusHasTimeInStatus = statusRows.some(r => r.avgTimeInStatus != null);
  const statusMax = Math.max(1, ...statusRows.map(r => r.items.length));

  // --- Section 3: by label (or coaching note) ---------------------------
  // Many-to-many: a single flagged item with two labels lands in both groups,
  // same shape as the breakdown lens. Group total counts can exceed the
  // unique-item count; the section caption clarifies this for the user.
  /** @type {Map<string, NormalizedIssue[]>} */
  const byLabel = new Map();
  let anyLabelled = 0;
  flagged.forEach(r => {
    const labels = blockedCauseLabels(r);
    if (labels.length) {
      anyLabelled++;
      labels.forEach(l => {
        if (!byLabel.has(l)) byLabel.set(l, []);
        /** @type {NormalizedIssue[]} */ (byLabel.get(l)).push(r);
      });
    }
  });
  const labelRows = [...byLabel.entries()]
    .map(([label, items]) => ({ label, items }))
    .sort((a, b) => b.items.length - a.items.length)
    .slice(0, 8); // top 8; anything beyond is rare for blocker labels
  const labelMax = Math.max(1, ...labelRows.map(r => r.items.length));

  // Reconcile the by-age buckets back to the headline when some flagged items can't be
  // placed, so the section never silently shows fewer than the total above.
  const ageCaveat = ageUndateable > 0
    ? html` <span class="blocker-cluster-section-caveat">${plural(ageUndateable, 'flagged item')} ${ageUndateable === 1 ? 'is' : 'are'} not shown by age (missing or future-dated created date) but still counted in the ${plural(flagged.length, 'flagged item')} above.</span>`
    : '';
  const ageSection = html`
    <div class="blocker-cluster-section" data-cluster="age">
      <div class="blocker-cluster-section-header">
        <div class="blocker-cluster-section-title">${state.githubRepository ? 'Calendar age since filed' : 'By age \u00b7 always available'}</div>
        <div class="blocker-cluster-section-note">${state.githubRepository ? 'Calendar age since filed.' : 'Calendar age since the item was created.'} The <strong>${ageBuckets[ageBuckets.length-1].label}</strong> bucket is the standing escalation list.${ageCaveat}</div>
      </div>
      ${ageBuckets.map(b => blockerClusterRowHtml(
          'age', `${b.min}-${b.max === Infinity ? 'inf' : b.max}`, b.label, b.items.length, ageMax,
          b.items.length === 0 ? '' : `oldest ${Math.floor(Math.max(...b.items.map(r => r.created ? (+now - +r.created) / MS_PER_DAY : 0)))}d`,
          { escalation: b.escalation, disabled: b.items.length === 0 }
        ))}
    </div>
  `;

  // Status section gracefully degrades when time in status can't be computed — we still
  // show the count, just without the "avg Nd in status" meta line. Title/row wording
  // follows perStatusTiming: "status" once a per-status figure is shown,
  // else the pre-existing category-level "stage" copy stays unchanged (the exact snapshot
  // wording is asserted).
  const statusSection = state.githubRepository
    ? html`<div class="blocker-cluster-section" data-cluster="status"><p class="card-empty">${GITHUB_REPOSITORY_NO_STAGES}</p></div>`
    : html`
    <div class="blocker-cluster-section" data-cluster="status">
      <div class="blocker-cluster-section-header">
        <div class="blocker-cluster-section-title">By current status \u00b7 ${statusHasTimeInStatus ? (allPerStatusTiming ? 'avg time in status shown' : 'avg time in stage shown') : 'time in stage unavailable for this dataset'}</div>
        <div class="blocker-cluster-section-note">Which step in the workflow is holding things up. Long time in a single stage is a process-level signal.</div>
      </div>
      ${statusRows.map(r => blockerClusterRowHtml(
          'status', r.status, r.status, r.items.length, statusMax,
          r.avgTimeInStatus != null ? `avg ${r.avgTimeInStatus.toFixed(1)}d in this ${r.rowPerStatusTiming ? 'status' : 'stage'}` : ''
        ))}
    </div>
  `;

  // Label section: either show clusters OR show the coaching note when no
  // flagged item carries any labels. The note teaches the user how to enable
  // this view without making it the primary signal.
  const labelSection = anyLabelled === 0 ? html`
    <div class="blocker-cluster-section" data-cluster="label">
      <div class="blocker-cluster-section-header">
        <div class="blocker-cluster-section-title">By label \u00b7 not enabled</div>
      </div>
      <div class="blocker-cluster-coaching">
        <strong>Tip.</strong> Add labels to flagged items to enable cause-based clustering \u2014 e.g.
        <code>waiting-on-vendor</code>, <code>dependency</code>, <code>awaiting-clarification</code>,
        <code>data-not-ready</code>. Once items carry these labels, this section will group blockers by root cause.
      </div>
    </div>
  ` : html`
    <div class="blocker-cluster-section" data-cluster="label">
      <div class="blocker-cluster-section-header">
        <div class="blocker-cluster-section-title">By label \u00b7 ${anyLabelled} of ${flagged.length} flagged items have labels</div>
        <div class="blocker-cluster-section-note">Group totals may exceed the flagged-item count when items carry multiple labels.</div>
      </div>
      ${labelRows.map(r => blockerClusterRowHtml(
          'label', r.label, r.label, r.items.length, labelMax, ''
        ))}
    </div>
  `;

  setHtml(body, html`<div class="blocker-clusters">
    ${ageSection}
    ${statusSection}
    ${labelSection}
  </div>`);
}

// A blocked span in days for the episode surfaces (the card's figures and the drill-in's
// badges): minutes under an hour, hours under a day, else days to one decimal. A
// twenty-minute block must not read as "0h", which looks like nothing happened.
/** @param {number} v @returns {string} */
function fmtBlockedDays(v) {
  return v * 24 < 1 ? `${Math.round(v * 24 * 60)}m` : v < 1 ? `${(v * 24).toFixed(0)}h` : `${v.toFixed(1)}d`;
}

// ============================================================================
// BLOCKED EPISODES, CLUSTERED BY CAUSE
// ============================================================================
// The Blocker Clustering practice over the card's own window: every blocked episode that
// touched the window, grouped by cause label, with count, total blocked days and the
// shortest, median and longest episode. Reads computeBlockerClustering (07-breakdown.js),
// the same function the blockerClusteringCost coach card reads, so the two cannot disagree.
// The card's window replaces the global date filter (the control is a defaulted per-chart
// window, PER_CHART_DATE_DEFAULTS); the other global filters still apply.
// Unavailable on every CSV path, with the why and the next action, never a figure.
function renderBlockerClustering() {
  const body = document.getElementById('blockerClusteringBody');
  if (!body) return;
  if (state.githubRepository) {
    state.blockerClustering = null;
    setHtml(body, html`<p class="card-empty">This repository read has no blocked-label history.</p>`);
    return;
  }
  updateChartDateControl('blockerClustering');
  const c = computeBlockerClustering();
  if (!c.available) {
    state.blockerClustering = null;
    const unavailable = {
      'github-label-history': GITHUB_BLOCKED_HISTORY_GAP,
      'no-window': html`<strong>No dated events were found to anchor a window,</strong> so blocked episodes cannot be placed in time.
          ${IS_DESKTOP
            ? 'Load a dataset whose items carry created or resolved dates, or pull the board live, to see them.'
            : 'A CSV needs item creation or resolution dates to anchor the window. Only the desktop app reads the flag history needed for Blocker Clustering.'}`,
      'no-rows': html`<strong>No items match the current filters,</strong> so there are no blocked episodes to cluster.
          Widen the filters; the Exclude sub-tasks toggle counts too.`,
      'no-flag-history': html`<strong>No flag history in this data,</strong> so blocked episodes cannot be clustered.
          A CSV export says only whether an item is flagged right now, not when it was blocked.
          ${IS_DESKTOP
            ? 'Load the board live from the desktop app to see every blocked episode in the window you choose (the last 30 days by default).'
            : 'Only the desktop app reads that history from a live board.'}
          The currently blocked list above still works.`,
    };
    setHtml(body, html`<p class="card-empty">${unavailable[c.reason]}</p>`);
    return;
  }
  const windowLabel = `${c.window.from ? formatScopeDate(c.window.from) : 'the earliest record'} to ${c.window.to ? formatScopeDate(c.window.to) : 'the latest pull'}`;
  state.blockerClustering = { ...c, windowLabel };
  const malformedCaveat = c.malformed > 0
    ? html` <span class="blocker-cluster-section-caveat">${plural(c.malformed, 'stored flag interval')} could not be read and ${c.malformed === 1 ? 'was' : 'were'} skipped.</span>`
    : '';
  if (c.episodeCount === 0) {
    setHtml(body, html`<p class="card-empty">
      <strong>No blocked episodes touched ${windowLabel}.</strong>
      ${state.githubProject
        ? html`Episodes stop at completion or the last read. ${state.filteredNoDate.some(r => /** @type {BlockedTime|null} */ (getBlockedTime(r))?.intervals.length)
          ? 'Widen the window to look further back.'
          : 'Check the issue label timeline in GitHub.'}`
        : 'Widen the window to look further back.'}${malformedCaveat}
    </p>`);
    return;
  }

  const max = Math.max(1, ...c.clusters.map(cl => cl.totalDays));
  const fmt = fmtBlockedDays;
  const rows = c.clusters.map(cl => blockerClusterRowHtml(
    'episodes', cl.key, cl.key, cl.count, max,
    causeSourcesLabel(cl),
    {
      chipNoun: 'episode',
      bar: cl.totalDays,
      figures: [['days blocked', fmt(cl.totalDays)], ['shortest', fmt(cl.shortest)], ['median', fmt(cl.median)], ['longest', fmt(cl.longest)]],
    }
  ));
  const noCauseTip = c.clusters.some(cl => cl.key === NO_CAUSE_KEY) ? html`
      <div class="blocker-cluster-coaching">
        <strong>Tip.</strong> Open the "no cause recorded" group and tag each episode with its cause, for example
        <code>waiting on vendor</code>, <code>awaiting clarification</code> or <code>data not ready</code>; it moves
        under that cause on the next render, and the tag stays on this machine. Add ${state.githubProject ? 'cause labels to blocked issues in GitHub' : 'labels to flagged items in Jira'}
        as the block happens too, and they group here on every pull.
      </div>` : '';
  // The cause-tag store's read problems, disclosed rather than silently thinner clustering.
  const tagsCaveat = state.causeTagsReadIssue === 'unreadable'
    ? html` <span class="blocker-cluster-section-caveat">Stored cause tags on this machine could not be read; tags added now apply for this session only.</span>`
    : state.causeTagsReadIssue && state.causeTagsReadIssue.dropped > 0
      ? html` <span class="blocker-cluster-section-caveat">${plural(state.causeTagsReadIssue.dropped, 'stored cause tag')} could not be read and ${state.causeTagsReadIssue.dropped === 1 ? 'was' : 'were'} skipped.</span>`
      : '';

  setHtml(body, html`<div class="blocker-clusters">
    <div class="blocker-cluster-section" data-cluster="episodes">
      <div class="blocker-cluster-section-header">
        <div class="blocker-cluster-section-title">By cause \u00b7 ${plural(c.clusters.length, 'cause')} \u00b7 days blocked per episode, whole episode counted</div>
        <div class="blocker-cluster-section-note">${state.githubProject
          ? 'A recorded blocked episode is one stretch of time an issue carried the blocked label. A cause is another GitHub label on the issue or a tag added here on the episode. ' + GITHUB_BLOCKED_HISTORY_LIMIT
          : html`A blocked episode is one stretch of time an item carried the Impediment flag; how long each cause took to clear matters more than how often it happened. A cause is a Jira label on the item, a tag added here on the episode, or a Jira &quot;is blocked by&quot; link.`}</div>
      </div>
      ${rows}
      ${noCauseTip}
    </div>
    ${state.githubProject ? '' : blockingTicketsSectionHtml(c)}
    <div class="blocker-cluster-footer">
      ${plural(c.episodeCount, state.githubProject ? 'recorded episode' : 'episode')} across ${plural(c.itemCount, 'item')} touched ${windowLabel};
      ${state.githubProject ? `${plural(c.openCount, 'episode')} capped at completion or the last read` : `${c.openCount} still blocked as of the last pull`}; an episode with several causes counts in each.
      An episode that began before the window counts in full; ${c.beganBeforeCount} of ${c.episodeCount} began before it.${malformedCaveat}${tagsCaveat}
    </div>
  </div>`);
}

// Where a cluster's causes came from, for the row meta: the reader must be able to tell a
// Jira label (set in Jira) from a tag typed here (removable in the drill-in) from a link.
/** @param {BlockerEpisodeCluster} cl @returns {string} */
function causeSourcesLabel(cl) {
  if (cl.key === NO_CAUSE_KEY) return 'no label, tag or link';
  /** @type {Record<string, string>} */
  const words = { label: state.githubProject ? 'GitHub label' : 'Jira label', tag: 'tagged here', dependency: 'Jira issue links' };
  return (cl.sources || []).map(s => words[s] || s).join(' \u00b7 ');
}

// The dependency view: blocking tickets read from Jira "is blocked by" links at
// pull time, ranked by the blocked days of the episodes on the items they were linked to.
// Three honest degrade states before any figure: the pull returned no links field for any
// item (linking off for the site, an older pull, or nothing the account may see), links
// were returned but no item has one, or links exist but none of the blocked-by kind.
/** @param {BlockerClusteringAvailable} c */
function blockingTicketsSectionHtml(c) {
  const fmt = fmtBlockedDays;
  const linksCaveat = html`${c.malformedLinks > 0
    ? html` <span class="blocker-cluster-section-caveat">${plural(c.malformedLinks, 'stored link record')} could not be read and ${c.malformedLinks === 1 ? 'was' : 'were'} skipped.</span>`
    : ''}${c.links.available && c.links.itemsUnavailable > 0
    ? html` <span class="blocker-cluster-section-caveat">${plural(c.links.itemsUnavailable, 'item')} with a blocked episode in this window returned no links field, so ${c.links.itemsUnavailable === 1 ? 'its' : 'their'} dependencies are unknown.</span>`
    : ''}`;
  let inner;
  if (!c.links.available) {
    inner = html`<p class="card-empty"><strong>Dependencies from Jira issue links are unavailable:</strong> this pull returned no issue links for any item.
      Either work item linking is off for the site (Settings &gt; Work items &gt; Work item linking), the pull was made by an earlier Flowgauge version (Refresh the board),
      or the account cannot browse the linked projects. Labels and cause tags still cluster above.${linksCaveat}</p>`;
  } else if (c.links.itemsWithLinks === 0) {
    inner = html`<p class="card-empty"><strong>No issue links were returned for any item with a blocked episode in this window,</strong> so no dependency can be read here.
      Jira returns the same for a site with linking off and for items that simply have no links. If you expected a dependency, check that work item linking is on (Settings &gt; Work items &gt; Work item linking) and that the blocking issue is linked in Jira, then refresh the board.${linksCaveat}</p>`;
  } else if (c.blockers.length === 0) {
    inner = html`<p class="card-empty"><strong>${plural(c.links.itemsWithLinks, 'item')} with a blocked episode in this window ${c.links.itemsWithLinks === 1 ? 'carries' : 'carry'} issue links, none of the blocked-by kind</strong>
      (is blocked by, depends on, is waiting on), so no episode is attributed to a dependency. To attribute an episode, link the blocking issue in Jira with one of those link types, then refresh the board.${linksCaveat}</p>`;
  } else {
    const max = Math.max(1, ...c.blockers.map(b => b.totalDays));
    const rows = c.blockers.map(b => blockerClusterRowHtml(
      'blocker', b.key, b.key, b.count, max,
      b.summary ? `${b.summary} \u00b7 ${plural(b.itemCount, 'item')}` : plural(b.itemCount, 'item'),
      { chipNoun: 'episode', bar: b.totalDays, figures: [['days blocked', fmt(b.totalDays)]] }
    ));
    inner = html`${rows}
      <div class="blocker-cluster-footer">Links are read as they stand at pull time: a link added after an episode counts for that episode, and a link removed before the pull is not seen.
      A linked issue in a project this account cannot browse is left out of the pull, and so out of this ranking.
      An episode waiting on two tickets counts in full under each.${linksCaveat}</div>`;
  }
  return html`<div class="blocker-cluster-section" data-cluster="blockers">
      <div class="blocker-cluster-section-header">
        <div class="blocker-cluster-section-title">Blocking tickets \u00b7 ranked by blocked days on the items they were linked to</div>
        <div class="blocker-cluster-section-note">An item linked in Jira as "is blocked by" another ticket waited on that ticket; the whole blocked episode counts.</div>
      </div>
      ${inner}
    </div>`;
}
