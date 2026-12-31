// ── SAMPLE COACH CONVERSATION — the hosted demo's read-only picture of the desktop coach chat ────
// Written in advance about the whole sample board as it first opens: no AI runs and it takes no input. Its figures are
// typed here, so scripts/lib/coach-tools.test.mjs checks each against the Coach's own tools.

/** @param {string[]} tools @param {string} text @returns {AiAssistantTurn} */
function coachSampleAnswer(tools, text) {
  return { role: 'assistant', text, tools, grounding: [], ungrounded: [], outdated: [], actions: [] };
}

/** @type {AiTurn[]} */
const COACH_SAMPLE_TURNS = [
  { role: 'user', text: 'How long does our work usually take?' },
  coachSampleAnswer(
    [aiToolLine('percentileOf', { metric: 'cycle', percentile: '50' }), aiToolLine('percentileOf', { metric: 'cycle', percentile: '85' })],
    'Half of your delivered items had a Cycle Time of **12.9 days** or less, and 85% took **23 days** or less. That is based on 388 delivered items. If someone asks how long a new item will take once started, 23 days is the safer answer.'),
  { role: 'user', text: 'What should we look at first in stand-up?' },
  coachSampleAnswer(
    [aiToolLine('agingAndBlocked', {}), aiToolLine('percentileOf', { metric: 'cycle', percentile: '95' })],
    'Start with **NOVA-426** and **NOVA-425**. They are your two oldest items in progress, both are in Code Review and both are flagged as blocked. Each is already older than 35 days, the Cycle Time that 95% of your delivered items stayed within. NOVA-428 is blocked too, in In Progress. Agree who will clear the two reviews before anyone starts new work.'),
];

// The card at the top of the Findings view, while the hosted demo shows its sample board.
/** @returns {SafeHtml|''} */
function coachSampleHtml() {
  if (!isHostedDemo() || state.sampleWeeks === null) return '';
  return html`<div class="card"><div class="coach-sample">
    <div class="coach-sample-head"><h3 class="card-title">Sample Coach conversation</h3><span class="board-switcher-source">Sample</span></div>
    <p class="coach-ai-sub">Written in advance about the whole sample board as it first opens. No AI runs on this page and it takes no questions. In Flowgauge Desktop, Coach answers your own questions with a provider key you supply or a model server on your computer.</p>
    ${COACH_SAMPLE_TURNS.map(aiTurnHtml)}
  </div></div>`;
}
