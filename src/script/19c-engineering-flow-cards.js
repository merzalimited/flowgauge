// ============================================================================
// ENGINEERING FLOW CARDS: the Review Response Time, Change Lead Time and Deployment Frequency cards' DOM
// ============================================================================
// Writes the text 19d builds into the cards 11-rendering.js emits for a GitHub source, and hands each
// card's view to its charts in 19e. This file reads no record, sample or week: the card text carries
// everything it writes.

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

// One card's repository select, shown only with several repositories to choose from; its options are built as
// DOM text. The three cards share one choice, and `chosen` re-renders every card that follows it.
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
  if (!document.getElementById('reviewResponseCard')) return;
  const repositories = engineeringSelectableRepositories();
  for (const id of ['reviewResponseRepository', 'changeLeadRepository']) {
    renderEngineeringRepositorySelect(id, repositories, repositories.length ? engineeringShownMember().nameWithOwner : null, renderEngineeringFlow);
  }
  const review = reviewResponseView();
  renderEngineeringCard('reviewResponse', reviewResponseCardText(review));
  renderReviewResponseScatter(review);
  renderReviewResponseHist(review);
  const change = changeLeadView();
  renderEngineeringCard('changeLead', changeLeadCardText(change));
  renderChangeLeadScatter(change);
  renderChangeLeadHist(change);
  renderDeploymentFrequency();
}

// A combined repository load pools the other two cards, so its choice re-renders this card alone; a Project's
// choice is the three cards'.
function renderDeploymentFrequency() {
  const view = deploymentFrequencyView();
  const card = deploymentFrequencyCardText(view);
  renderEngineeringRepositorySelect('deploymentFrequencyRepository', view.coverage.map(({ repository }) => repository),
    view.shown ? view.shown.repository : null, state.githubProject ? renderEngineeringFlow : renderDeploymentFrequency);
  const footnote = /** @type {HTMLElement} */ (document.getElementById('deploymentFrequencyFootnote'));
  footnote.hidden = card.footnote === null;
  footnote.textContent = card.footnote ?? '';
  // A lone member's gap is already the chart's message.
  renderEngineeringEntries('deploymentFrequency', card.entries);
  renderDeploymentFrequencyChart(view);
}
