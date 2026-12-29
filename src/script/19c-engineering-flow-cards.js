/** @param {string} id @param {string} label */
function engineeringAction(id, label) {
  return html`<button type="button" class="kpi-tile-action engineering-action" aria-haspopup="dialog" data-inspect="${id}">
    <span class="engineering-label">${label}</span>
    <span class="engineering-summary"></span>
  </button>`;
}

/** @param {string} id @param {string|number} value @param {string} note @param {SafeHtml|string} [visual] */
function renderEngineeringSummary(id, value, note, visual = '') {
  const body = /** @type {HTMLElement} */ (document.querySelector(`.engineering-action[data-inspect="${id}"] .engineering-summary`));
  setHtml(body, html`<span class="engineering-reading"><span class="engineering-value">${value}</span>${visual}</span>
    <span class="engineering-caption">${note}</span>`);
}

/** @param {string} id @param {ReviewResponseView|ChangeLeadView} view @param {string} noun @param {{lead: string, rest: string}} empty */
function renderDurationSummary(id, view, noun, empty) {
  const samples = view.records?.samples;
  if (!samples?.length) {
    renderEngineeringSummary(id, 'Unavailable', `${empty.lead} ${empty.rest}`);
    return;
  }
  const p85 = percentile(samples.map(sample => sample.days), 85);
  const recent = [...samples].sort((a, b) => a.at - b.at).slice(-12).map(sample => sample.days);
  const bars = engineeringBars(recent, `Latest durations in time order: ${recent.map(days => engineeringDuration(days, view.unit)).join(', ')}`);
  renderEngineeringSummary(id, engineeringDuration(p85, view.unit), `85th percentile · ${plural(samples.length, noun)}`, bars);
}

// One card's text: the comparison beside a timed distribution, and the footnote and records
// whenever a member was read. `id` is the prefix of the card's element ids.
/** @param {string} id @param {EngineeringCardText|null} card */
function renderEngineeringCard(id, card) {
  const trend = /** @type {HTMLElement} */ (document.getElementById(`${id}Trend`));
  trend.hidden = !card || card.trend === null;
  trend.textContent = card && card.trend !== null ? card.trend : '';
  const footnote = /** @type {HTMLElement} */ (document.getElementById(`${id}Footnote`));
  footnote.hidden = !card;
  footnote.textContent = card ? card.footnote : '';
  renderEngineeringEntries(id, card ? card.entries : []);
}

// A card's records list, one row per [key, evidence] pair, hidden when there is none.
/** @param {string} id @param {[string, string][]} entries */
function renderEngineeringEntries(id, entries) {
  const records = /** @type {HTMLElement} */ (document.getElementById(`${id}Records`));
  records.hidden = entries.length === 0;
  setHtml(/** @type {HTMLUListElement} */ (records.querySelector('ul')), html`${entries
    .map(([key, evidence]) => html`<li class="quality-review-entry"><span>${key}</span><span>${evidence}</span></li>`)}`);
}

// Projects share one choice. A combined repository load only switches weekly frequency.
/** @param {string} id @param {string[]} repositories @param {string|null} shown @param {() => void} chosen */
function renderEngineeringRepositorySelect(id, repositories, shown, chosen) {
  const select = /** @type {HTMLSelectElement} */ (document.getElementById(id));
  select.hidden = repositories.length < 2;
  select.replaceChildren(...repositories.map(repository => {
    const option = document.createElement('option');
    option.value = repository;
    option.textContent = repository;
    return option;
  }));
  if (shown) select.value = shown;
  select.onchange = () => {
    state.engineeringRepository = select.value;
    chosen();
  };
}

function renderEngineeringFlow() {
  const section = document.getElementById('engineeringFlow');
  if (!section) return;
  section.onclick = event => {
    const button = /** @type {Element} */ (event.target).closest('button[data-inspect]');
    if (button instanceof HTMLButtonElement) openEngineeringInspector(button);
  };
  const repositories = engineeringSelectableRepositories();
  renderEngineeringRepositorySelect('reviewResponseRepository', repositories,
    repositories.length ? engineeringShownMember().nameWithOwner : null, renderEngineeringFlow);
  const review = reviewResponseView();
  const human = hasHumanReview();
  const response = /** @type {HTMLButtonElement} */ (section.querySelector('.engineering-strip [data-inspect="reviewResponseCard"]'));
  const coverage = /** @type {HTMLButtonElement} */ (section.querySelector('.engineering-heading [data-inspect="reviewResponseCard"]'));
  response.hidden = !human;
  coverage.hidden = human || !(review.gaps.length || review.records?.counts.waiting || review.records?.counts.notTimed
    || review.records?.coverage.some(member => member.status === 'read' && member.capped));
  if (human) renderDurationSummary('reviewResponseCard', review, 'timed pull request', reviewResponseEmptyMessage(review));
  renderEngineeringCard('reviewResponse', reviewResponseCardText(review));
  renderReviewResponseScatter(review);
  renderReviewResponseHist(review);

  const change = changeLeadView();
  const status = productionStatus(change);
  const rest = /** @type {HTMLElement} */ (document.getElementById('productionRest'));
  const grid = /** @type {HTMLElement} */ (document.getElementById('productionGrid'));
  const heading = /** @type {HTMLElement} */ (document.getElementById('productionHeading'));
  rest.hidden = status === null;
  /** @type {HTMLElement} */ (document.getElementById('productionInfo')).hidden = rest.hidden;
  grid.hidden = heading.hidden = !rest.hidden;
  const opener = state._panelReturnFocus;
  if (opener instanceof HTMLButtonElement && section.contains(opener) && !opener.checkVisibility()) {
    const target = opener.dataset.inspect === 'productionInfo' ? 'deploymentFrequencyCard' : opener.dataset.inspect;
    const actions = [...section.querySelectorAll('button[data-inspect]')].filter(button => button.checkVisibility());
    state._panelReturnFocus = actions.find(button => button.getAttribute('data-inspect') === target) ?? actions[0];
  }
  if (status) {
    /** @type {HTMLElement} */ (document.getElementById('productionStatus')).textContent = `Production delivery (DORA) · ${status}`;
  } else {
    renderDurationSummary('changeLeadCard', change, 'timed commit', changeLeadEmptyMessage(change));
    renderEngineeringSummary('changeFailureCard', 'Not yet measured', 'Needs deployments linked to interventions.');
    renderEngineeringSummary('recoveryCard', 'Not yet measured', 'Needs failure and service restoration times.');
  }
  renderEngineeringCard('changeLead', changeLeadCardText(change));
  renderChangeLeadScatter(change);
  renderChangeLeadHist(change);
  renderDeploymentFrequency();
}

// A combined repository load pools durations, but never sums deployments across repositories.
function renderDeploymentFrequency() {
  const view = deploymentFrequencyView();
  const card = deploymentFrequencyCardText(view);
  const repositories = state.githubProject ? [] : view.coverage.map(({ repository }) => repository);
  renderEngineeringRepositorySelect('deploymentFrequencyRepository', repositories, view.shown?.repository || null, renderDeploymentFrequency);
  if (view.gap) {
    renderEngineeringSummary('deploymentFrequencyCard', 'Unavailable', `${view.gap.lead} ${view.gap.next}`);
  } else {
    const { counted, weeks, capped } = view.shown;
    const recent = weeks.slice(-12);
    const bars = engineeringBars(recent.map(week => week.count),
      `Latest weekly successes: ${recent.map(week => week.count + (week.partial ? ' (partial)' : '')).join(', ')}`,
      recent.map(week => week.partial));
    renderEngineeringSummary('deploymentFrequencyCard', counted,
      `${capped ? 'Observed successes' : 'Successes'} in ${plural(weeks.length, 'week')}${weeks.some(week => week.partial) ? ' · Includes partial weeks' : ''}`, bars);
  }
  const footnote = /** @type {HTMLElement} */ (document.getElementById('deploymentFrequencyFootnote'));
  footnote.hidden = card.footnote === null;
  footnote.textContent = card.footnote ?? '';
  renderEngineeringEntries('deploymentFrequency', card.entries);
  renderDeploymentFrequencyChart(view);
}
