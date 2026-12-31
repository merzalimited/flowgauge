// ── SAMPLE USAGE — the hosted demo's made-up answers to the Usage view's questions ────────────
// The hosted demo has no usage file, so its Usage view asks this piece in place of the desktop bridge. The answers are a
// static file of the same shape, for one repository and 30 days, that ties to the sample board and to no other.

const USAGE_SAMPLE_URL = 'fixtures/demo_usage_summary.json';

/**
 * @typedef {{schema: 1, asOf: string, extent: Omit<UsageExtent, 'revision'>, summary: DesktopAnswers['usage_summary'],
 *   pullRequests: UsagePullRequestRead}} UsageSample
 */

// `file` is the fetch, shared by everyone who asks and dropped when it fails, so the next ask fetches again. `held` is the
// file's sample at the dates of the board shifted by `weeks`.
/** @type {{file: Promise<unknown>|null, held: {weeks: number, sample: UsageSample}|null}} */
const usageSample = { file: null, held: null };

function usageSampleBuild() {
  return isHostedDemo();
}

// The loaded sample while the board it belongs to is the one loaded, else null.
/** @returns {UsageSample|null} */
function usageSampleHeld() {
  const { held } = usageSample;
  return held !== null && held.weeks === state.sampleWeeks ? held.sample : null;
}

// The clock the Usage view reads: noon on the sample's last day, so its 30 days are the period, or the real time.
function usageNow() {
  const sample = usageSampleHeld();
  return sample ? new Date(`${sample.asOf}T12:00:00`) : new Date();
}

/** @returns {Promise<unknown>} */
function usageSampleFile() {
  usageSample.file ??= (async () => {
    const res = await fetch(USAGE_SAMPLE_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  })().catch((err) => {
    usageSample.file = null;
    throw err;
  });
  return usageSample.file;
}

// The file's dates are the sample CSV's own, without a zone. Each moves by the board's whole weeks in UTC, so a clock change
// cannot bend it, and is then read as the visitor's local time, as the board's dates are: a day stays a day, a `resets`
// entry becomes seconds, an `…Ms` field milliseconds and an `…At` field an ISO instant.
/** @param {unknown} value @param {number} weeks @param {string} [field] @returns {unknown} */
function usageSampleDated(value, weeks, field = '') {
  if (Array.isArray(value)) return value.map((item) => usageSampleDated(item, weeks, field === 'resets' ? field : ''));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, usageSampleDated(item, weeks, key)]));
  }
  if (typeof value !== 'string') return value;
  /** @param {string} stamp */
  const moved = (stamp) => new Date(Date.parse(stamp + 'Z') + weeks * 7 * MS_PER_DAY).toISOString().slice(0, 23);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return moved(`${value}T00:00:00.000`).slice(0, 10);
  if (field === 'resets') return Date.parse(moved(value)) / 1000;
  if (field.endsWith('Ms')) return Date.parse(moved(value));
  if (field.endsWith('At')) return new Date(moved(value)).toISOString();
  return value;
}

// Holds the sample at the loaded board's dates, or throws when the file cannot be fetched or is not the sample.
/** @param {number} weeks @returns {Promise<UsageSample>} */
async function usageSampleLoad(weeks) {
  const file = await usageSampleFile();
  if (usageSample.held?.weeks !== weeks) {
    const sample = /** @type {UsageSample} */ (usageSampleDated(file, weeks));
    const extent = Object(Object(sample).extent);
    if (Object(sample).schema !== 1 || !usagePullRequestReadValid(sample.pullRequests, Object(sample.pullRequests).repository)
      || ![extent.allowanceByRuntime, extent.runtimes, extent.repositories].every(Array.isArray)
      || ![...extent.runtimes, ...extent.repositories].every((name) => typeof name === 'string')
      || !extent.allowanceByRuntime.every((/** @type {unknown} */ entry) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && Number.isFinite(entry[1]))
      || ![extent.turns, extent.firstMs, extent.lastMs, extent.allowanceFirstMs, extent.allowanceLastMs].every(Number.isFinite)) throw new Error('the response is not the sample usage');
    usageSample.held = { weeks, sample };
  }
  return usageSample.held.sample;
}

// Answers usage_extent and usage_summary as the desktop does, and rejects with a kind usageShowFailure words. The view's
// decoder first reads a copy, so a malformed file, or one whose tools or days disagree, is a failure and never a
// half-drawn or mislabelled page; it is then dropped with the repository seeded from it, so Try again starts from a new fetch.
/**
 * @template {'usage_extent'|'usage_summary'|'usage_page'} C
 * @param {C} cmd @returns {Promise<DesktopAnswers[C]>}
 */
async function usageSampleAnswer(cmd) {
  const weeks = state.sampleWeeks;
  if (weeks === null) return Promise.reject({ kind: 'sample-other-board' });
  /** @type {unknown} */
  let answer;
  try {
    const { extent, summary } = await usageSampleLoad(weeks);
    if (cmd === 'usage_extent') answer = { ...extent, revision: 1 };
    else if (cmd === 'usage_summary') {
      const request = usageSummaryRequest(usageNow());
      answer = usageSampleSummary(summary, request.query.runtime);
      const decoded = usageReceiveToolSummaries(structuredClone(/** @type {DesktopAnswers['usage_summary']} */ (answer)), request);
      // The decoder leaves `pr` unset for a pull request the sample's list does not hold.
      const drawable = [decoded, ...decoded.toolSummaries.values()].every(({ pullRequests: figures }) => figures
        && [...figures.scoped.pullRequests.values(), ...figures.scoped.unmatched, ...figures.cohort.costs, ...figures.cohort.priced].every(({ pr }) => pr));
      if (!drawable) throw new Error('the sample usage cannot be drawn');
      const tools = new Set(summary.toolSummaries.map(([name]) => name));
      const oneForEachTool = tools.size === summary.toolSummaries.length && JSON.stringify([...tools].sort()) === JSON.stringify([...extent.runtimes].sort());
      const asked = /** @type {Extract<UsageQueryRange, {kind: 'between'}>} */ (request.query.range);
      const forTheDaysAsked = [summary, ...summary.toolSummaries.map(([, figuresOfTool]) => figuresOfTool)]
        .every(({ figures }) => figures.start === asked.from && figures.end === asked.to);
      if (!oneForEachTool || !forTheDaysAsked) throw new Error('the parts of the sample usage disagree');
    } else throw new Error(`the sample usage does not answer ${cmd}`);
  } catch (err) {
    console.error(err);
    Object.assign(usageSample, { file: null, held: null });
    state.usage.repoSeeded = false;
    return Promise.reject({ kind: 'sample-unreadable' });
  }
  return /** @type {DesktopAnswers[C]} */ (answer);
}

// The file's answer is All tools' with each tool's beside it. The view asks for the tool picked and gets the others beside it.
/** @param {DesktopAnswers['usage_summary']} summary @param {string|null} runtime @returns {DesktopAnswers['usage_summary']} */
function usageSampleSummary(summary, runtime) {
  const { toolSummaries, ...all } = structuredClone(summary);
  /** @type {DesktopAnswers['usage_summary']['toolSummaries']} */
  const tools = [[null, all], ...toolSummaries];
  const picked = /** @type {(typeof tools)[number]} */ (tools.find(([name]) => name === runtime));
  return { ...picked[1], toolSummaries: tools.filter((tool) => tool !== picked) };
}

// Moves controls that need the desktop app out of sight, focus and the accessibility tree. They stay in the document,
// because the view's sync functions look them up by id.
/** @param {Element} parent @param {(Element|null)[]} controls */
function usageSampleSetAside(parent, controls) {
  const aside = document.createElement('div');
  aside.hidden = true;
  aside.inert = true;
  aside.append(.../** @type {Element[]} */ (controls));
  parent.append(aside);
}

// The view's fixed parts on the demo: marked as a sample, without what needs the desktop app.
/** @param {HTMLElement} section */
function usageSampleFrame(section) {
  if (!usageSampleBuild()) return;
  const head = /** @type {HTMLElement} */ (section.querySelector('.usage-view-head'));
  head.classList.add('usage-sample-head');
  insertHtml(/** @type {HTMLElement} */ (head.querySelector('h2')), 'afterend', html`<span class="board-switcher-source">Sample</span>`);
  insertHtml(head, 'afterend', html`<p class="usage-view-sub usage-sample-note">Made-up usage for the made-up sample board. Nothing was read from your computer. Flowgauge Desktop builds this view from your own Claude Code, Codex and Antigravity logs.</p>`);
  usageSampleSetAside(section, [
    ...['#usageSubnavRight', '#usagePrControls', '#usageDataPrivacy', '#usageDataActions', '#usageDataStatus', '#usageTelemetry'].map((id) => section.querySelector(id)),
    /** @type {HTMLElement} */ (section.querySelector('#usageDeleteOpen')).closest('details'),
  ]);
}

// The figures' controls on the demo: one line states the fixed scope, and the Tool pills stay.
function usageSampleControls() {
  const sample = usageSampleHeld();
  if (!sample) return;
  const controls = /** @type {HTMLElement} */ (document.getElementById('usageViewControls'));
  usageSampleSetAside(controls, ['.usage-scope-fields', '#usageRangePills', '.usage-range-more', '#usageFromField'].map((selector) => controls.querySelector(selector)));
  insertHtml(controls, 'afterbegin', html`<p class="usage-view-sub">30 days to ${fmtFullDate(usageNow())}, repository ${sample.pullRequests.repository.nameWithOwner}, all branches.</p>`);
}
