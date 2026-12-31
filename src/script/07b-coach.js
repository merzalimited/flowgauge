/* ════════════════════════════════════════════════════════════════════════
   FLOW COACH — deterministic insight panel (Layers 1 & 2; NO LLM, no key)
   ────────────────────────────────────────────────────────────────────────
   Turns the dashboard's already-computed flow detectors into plain-language
   coaching: "here is what this means + the canonical first move + where it
   comes from." Three layers: Layer 1 = the
   deterministic detectors (pure JS, already shipped — this file only ORCHESTRATES
   them, it does not re-do their math); Layer 2 = COACH_CARDS, the static
   knowledge pack below; Layer 3 = the BYOK coach chat in 07c-coach-ai.js (desktop
   only): it opens on the SAME fired signals this panel surfaces, so the panel is
   the oracle its opening read gets checked against, and every figure it states
   comes from the engine through 07d's tools. Because every figure this panel utters
   comes from a detector and never an LLM, it cannot hallucinate a number. The hosted
   demo's sample conversation (07e-coach-sample.js) is the exception: its figures are written
   in advance.

   IP FIREWALL (non-negotiable — locked decisions,
   RESEARCH-ku-license-boundary.md): COACH_CARDS and COACH_GUIDES prose is
   authored-original plain English citing ONLY the public canon (Vacanti / the
   CC BY-SA "Kanban Guide" / Little's Law / Reinertsen / statistical process
   control / Seddon). It carries NO Kanban University marks (AKT/KCP/STATIK/KMM,
   course names) and no text from the all-rights-reserved KU "Official Kanban
   Guide". Both packs were authored via distill -> adversarial IP-strip verify
   -> accept (the Guides audit is recorded in RESEARCH-ku-license-boundary.md
   §9); this file is the single audited home for both, and scripts/lib/coach-cards.test.mjs
   keeps the verdict standing. Anything handed to a model as context (the
   coach chat, Layer 3) comes from here and nowhere else.

   Detector contracts baked into runCoachDetectors() (verified against source):
   - failureDemandSpike's detector is named computeFailureDemand (not ...Spike);
     the CARD id stays failureDemandSpike.
   - demandOverCapability fires on band red/amber AND a concurrent wip-creep
     signal — the "sustained" guard is this AND, not inside computeDemandCapability
     (whose .ratio is throughput/arrival, so a LOW ratio means demand > capability).
   - computeSleBreachRisk is called with only opts.windowDays so it uses the frozen
     data-derived baseline (a days-only call would silently couple the breach gate
     to the global SLE-confidence picker — the documented panel-slice contract).
   - both trend detectors compare the last state.trendWindowDays days with the
     same number before.
   - throughputInstability reads the WHOLE filtered delivery (buildMCPoolCounts
     over getCompleted()), independent of the forecast tab's group/window picker.
   ════════════════════════════════════════════════════════════════════════ */

// ── Layer 2 — the insight-card knowledge pack ───────────────────────────────
// One card per fired detector. Number-FREE structural coaching: the live figures
// come from the fired signal at render time, so no figure is ever
// invented. moveLens/moveLabel are UI routing (which lens the "what to do" button
// jumps to), not IP prose — multiModalLTD resolves its lens at render time off the
// signal's `primary` (bimodal -> breakdown lens; heavy-tail -> the scatter).
/**
 * @typedef {{id: string, severity: string, title: string, whatItMeans: string, move: string, citation: string, requiredData: string}} CoachCard
 * @typedef {{heading: string, paragraphs: string[], jiraParagraphs?: string[], bullets: string[]}} CoachGuideSection
 * @typedef {{id: string, title: string, summary: string, lens?: string, ladder?: 'lead'|'cycle', sections: CoachGuideSection[]}} CoachGuide
 * @typedef {{tab: string, target: string, breakdown?: string}} CoachLens
 * @typedef {{
 *   multiModalLTD: NonNullable<ReturnType<typeof computeMultiModalLTD>>,
 *   sleBreachRisk: NonNullable<ReturnType<typeof computeSleBreachRisk>>,
 *   agingBeyondSle: NonNullable<ReturnType<typeof computeAgingBeyondSle>>,
 *   agingBlockerCluster: NonNullable<ReturnType<typeof computeBlockerClusters>>,
 *   lowFlowEfficiency: NonNullable<ReturnType<typeof computeFlowEfficiency>>,
 *   failureDemandSpike: NonNullable<ReturnType<typeof computeFailureDemand>>,
 *   wipCreep: Extract<CfdDysfunctionSignal, {kind: 'wip-creep'}>,
 *   throughputInstability: NonNullable<ReturnType<typeof computeWeeklyThroughputStability>>,
 *   demandOverCapability: NonNullable<ReturnType<typeof computeDemandCapability>>,
 *   postCommitAbandon: NonNullable<ReturnType<typeof computeAbandonedSignals>>,
 *   blockerClusteringCost: NonNullable<ReturnType<typeof computeBlockerClusteringCost>>
 * }} CoachSignals  Each card's detector returns its own shape; the card id names which.
 * @typedef {CoachSignals[keyof CoachSignals]} CoachSignal
 * @typedef {{[K in keyof CoachSignals]: {cardId: K, signal: CoachSignals[K], severity: string}}[keyof CoachSignals]} CoachEntry
 * @typedef {{ref: unknown, lead: PercentileLadder|null, cycle: PercentileLadder|null, leadUnit: DurationUnit, cycleUnit: DurationUnit, cycleAllZero: boolean}} KpiDistLadders
 */
/** @type {Record<string, CoachCard>} */
const COACH_CARDS = {
  multiModalLTD: {
    id: 'multiModalLTD',
    severity: 'warn',
    title: `Lead time is not one clean group`,
    whatItMeans: `Your lead time (the calendar time from when an item starts until it finishes) does not form one tidy bunch. Instead it shows either two or more separate humps, where a fast group and a slow group sit side by side, or one long thin tail where a few items finish far later than the rest. When that happens, a single average or median hides what is really going on, because it blends items that behave very differently.`,
    move: `The usual first move depends on the shape, because each shape points at a different cause. If the chart has two or more humps, you are probably mixing different kinds of work in one picture, so split it by issue type or label to see each group on its own and read each one separately. If instead a few items stretch out in one long tail, the usual first move is to isolate those specific slow items and look for a cause they share, rather than pushing the whole team to go faster. Override this when you already know the split (for example a planned fast lane for one kind of work), in which case keeping them apart is the point, not a problem.`,
    citation: `Lead Time Distributions and reading histogram shape, Daniel Vacanti, "Actionable Agile Metrics for Predictability"`,
    requiredData: `Completed items with a computable lead time (start and finish dates), with enough of them to see the distribution shape`,
  },
  sleBreachRisk: {
    id: 'sleBreachRisk',
    severity: 'alert',
    title: `Your delivery promise is slipping`,
    whatItMeans: `A service level expectation (SLE) is a forecast of how long work should take, stated as a share of items finishing within a target number of days. Over recent periods the share of items hitting that target has been falling and has now dropped below the level you committed to, which means the team is keeping its delivery promise less often than it used to.`,
    move: `The usual first move is to look at what changed in the slower periods and fix it there, because a falling hit rate is almost always traceable to a specific cause: a bottleneck where work piles up, a jump in incoming demand, or items that have grown larger. Find that cause and intervene, or, if the work has genuinely changed shape and the old promise no longer fits, re-baseline the target honestly rather than keep reporting against a number you can no longer meet. Override this if you already know the dip is a one-off (for example a single unusually large item) and the underlying pace is steady.`,
    citation: `Service Level Expectations, "The Kanban Guide" (Vacanti / ProKanban, Creative Commons Attribution-ShareAlike); Daniel Vacanti, "Actionable Agile Metrics for Predictability"`,
    requiredData: `Completed items with a computable cycle time and a completion date, grouped into recent periods`,
  },
  agingBeyondSle: {
    id: 'agingBeyondSle',
    severity: 'alert',
    title: `Started and unfinished work is aging past your expectation`,
    whatItMeans: `Some started and unfinished items have already taken longer than most of your finished work ever did. The dashboard compares each open item's age against the historical spread of how long completed work took, and these items have passed the point where 85% of past work had already finished. Once an item is older than almost everything you have ever completed, the odds it finishes soon drop sharply, so each extra day it sits open is a day your delivery promise is more likely to break.`,
    move: `The usual first move is to focus on these specific items now rather than starting anything new, because age is the strongest early warning that an item is in trouble. Take the oldest ones first, find out what is holding each one up, whether a dependency, a blocker, or unclear scope, and clear that obstacle so the item can finish. Pulling these through is almost always worth more than starting fresh work, since an item that ages out quietly turns into the late delivery you did not see coming. Override this if you already know a particular item is deliberately parked for a reason you can explain, in which case set it aside and watch the rest.`,
    citation: `Aging Work in Progress and the Service Level Expectation, Daniel Vacanti, "Actionable Agile Metrics for Predictability"`,
    requiredData: `Started and unfinished items, plus enough completed work to measure the historical cycle-time percentiles to compare against. An item with no recorded work start is aged from its creation date, and the card says how many of its ages are estimated that way`,
  },
  failureDemandSpike: {
    id: 'failureDemandSpike',
    severity: 'warn',
    title: `A growing share of new work is fixing past mistakes`,
    whatItMeans: `A rising slice of the work entering your system is failure demand, meaning bugs, defects, and incidents created because something was not done right earlier, rather than demand for new value. When that share climbs, rework competes with new work for the same people and time, which stretches your delivery times and slows the value your team can ship.`,
    move: `The usual first move is to find and fix the source of the most common failures, because clearing defects faster only treats the symptom while the cause keeps refilling the queue. Group the recent defects and incidents, pick the category that shows up most, and address its root cause so that work stops being created in the first place. Override this if the rise is a one-off from a single known event or a recent change in how you classify work, in which case watch another period before acting.`,
    citation: `Failure demand versus value demand, from John Seddon, Vanguard`,
    requiredData: `Created items per period tagged by issue type, so bugs, defects, and incidents can be measured as a share of all created work over time`,
  },
  wipCreep: {
    id: 'wipCreep',
    severity: 'alert',
    title: `Recorded flow balance is climbing`,
    whatItMeans: `Recorded flow balance, created items minus recorded dated departures, has risen over recent weeks and held there. This balance includes backlog. Old resolution dates can exclude reopened work, and other closed outcomes can also leave the balance. Check the current board before treating it as unfinished work. A rising balance can prompt a closer look at intake and departures; it does not establish rising current work in progress.`,
    move: `The usual first move is to stop starting and start finishing: pause new work and pull the oldest in progress items through to done before pulling anything new, because lowering the amount of open work is the most direct way to shorten the wait for everything. Override this if the rise is a deliberate, temporary choice you can explain, such as onboarding several people or absorbing a known one off surge.`,
    citation: `Background on limiting work in progress: Little's Law relates average lead time, average work in progress and average throughput; the Kanban Guide (Creative Commons Attribution-ShareAlike). Recorded flow balance is not that work-in-progress measure.`,
    requiredData: `Created dates and recorded dated departures over recent weeks; the current board is needed to confirm unfinished work`,
  },
  throughputInstability: {
    id: 'throughputInstability',
    severity: 'warn',
    title: `Your weekly delivery rate swings a lot`,
    whatItMeans: `The number of items you finish each week jumps around far more than a steady process would, so the delivery rate is hard to predict from one week to the next. When the rate is this unstable, any forecast built on it comes out wide and unreliable, because the recent past is not a dependable guide to the near future.`,
    move: `The usual first move is to look for a specific cause behind the big swings before trusting a forecast, because not every change in delivery is just normal week-to-week noise. Check whether a low or high week lines up with a real event such as an outage, a large batch released at once, a holiday, or a change in who was working, and stabilise that before you lean on the numbers. If you already know the cause and it was a genuine one-off, you can set that week aside and forecast on the steadier weeks instead.`,
    citation: `Common-cause versus special-cause variation in an unstable process: Shewhart and Donald Wheeler, statistical process control; reinforced by Daniel Vacanti, "Actionable Agile Metrics for Predictability"`,
    requiredData: `Completed items with a completion date, bucketed into weekly throughput counts`,
  },
  demandOverCapability: {
    id: 'demandOverCapability',
    severity: 'alert',
    title: `Work is arriving faster than the team can finish it`,
    whatItMeans: `Over the recent window, new items are entering the board faster than completed items are leaving it, and recorded flow balance is climbing at the same time. That balance is created items minus recorded dated departures, including backlog. Old resolution dates can exclude reopened work, and other closed outcomes can also leave the balance. Check the current board before treating this sustained signal as rising unfinished work.`,
    move: `The usual first move is to shape the incoming demand or strengthen capability, not to push the team to start everything that arrives, because you cannot out-pace a structural gap by simply going faster. Shaping demand means triaging or deferring lower-value intake; strengthening capability means finding and relieving the one step where work piles up. If the surge is genuinely short-lived and you have evidence it will pass on its own, riding it out can be the right call instead.`,
    citation: `Managing flow through demand, capability, and work in progress (Little's Law); Donald Reinertsen, "Principles of Product Development Flow"`,
    requiredData: `Completed items with completion dates plus arrival (created) dates and recorded dated departures over the recent window, with the current board to confirm unfinished work`,
  },
  agingBlockerCluster: {
    id: 'agingBlockerCluster',
    severity: 'alert',
    title: `Blocked items are piling up`,
    whatItMeans: `Some of your in-progress work is flagged as blocked and has been sitting that way for a while. A blocked item cannot move until whatever is holding it up is cleared, so every day it waits is a day it ages without progress. When several blocked items build up, they tend to share a small number of underlying causes, and those few causes quietly set the pace for everything stuck behind them.`,
    move: `The usual first move is to work the standing list of the longest-blocked items first and group them by what is actually causing the block, because clearing the one cause that is holding up the most work frees the most flow at once. Find the largest cluster, whether it is a dependency, an approval, a person, or a system, and escalate or resolve that single cause before chasing the rest. Override this when a particular block is genuinely outside your control and known to clear on a fixed date, in which case set it aside and work the next cluster.`,
    citation: `Blocker Clustering, Klaus Leopold and Troy Magennis (group blockers by cause and quantify their cumulative delay)`,
    requiredData: `In-progress items flagged as blocked, with a start date so their standing age can be measured; cause labels and blocked-time history sharpen the clustering but are not required`,
  },
  lowFlowEfficiency: {
    id: 'lowFlowEfficiency',
    severity: 'warn',
    title: `Most of your cycle time is spent waiting, not working`,
    whatItMeans: `Flow efficiency is the share of an item's cycle time, the clock from when work starts until it finishes, that was spent actively worked on rather than sitting in a queue. Yours is low, which means items spend most of their life waiting between steps, for a review, a handoff, a dependency, or a free pair of hands, instead of being moved forward. A low number is common, but a low or falling one is the clearest sign that queues, not effort, are what set your delivery speed.`,
    move: `The usual first move is to attack the waiting rather than push people to work faster, because the wait is where most of the time goes. Look at where items sit idle between active steps, the handoffs and the columns where work piles up, and cut the biggest queue first, whether that means limiting how much work is open at once so items finish before new ones start, or removing a recurring dependency or approval that everything stalls behind. Override this if your work genuinely involves long unavoidable external waits you cannot compress, in which case track the number for a trend rather than against a target.`,
    citation: `Flow Efficiency and the ratio of work time to wait time, David J. Anderson, "Kanban: Successful Evolutionary Change for Your Technology Business"`,
    requiredData: `Completed items with a computable cycle time and active time, which needs time-in-status history or a status-transition export so the active versus waiting split can be measured`,
  },
  postCommitAbandon: {
    id: 'postCommitAbandon',
    severity: 'warn',
    title: `Started work is being cancelled before it delivers`,
    whatItMeans: `A noticeable share of items the team had already started were cancelled instead of finished, which means real capacity went into work that delivered no value. The waste also has a shape, such as a rising trend over time or a clustering in one work type or label, and that shape points to the cause.`,
    move: `The usual first move is to read the shape of the signal rather than just the count, because where the abandonment concentrates tells you why it is happening. A rising trend or a heavy clustering in one type or label often means work is being started too early, before it is truly ready, or that its scope keeps changing once it has begun. Tighten what "ready to start" means for that category so an item only enters active work once it is clear enough to finish. If a particular stream genuinely has to abandon work late as it learns, treat that as expected and watch the trend instead of the level.`,
    citation: `Started-then-cancelled work as flow waste, Daniel Vacanti, "Actionable Agile Metrics for Predictability"`,
    requiredData: `Completed and cancelled items with a start date and an end date, plus issue type or label for the composition split`,
  },
  blockerClusteringCost: {
    id: 'blockerClusteringCost',
    severity: 'warn',
    title: `One cause of blocking cost you the most`,
    whatItMeans: `Over the window on the Risk tab's blocked episodes card (the last 30 days unless you changed it), every stretch an item spent flagged as blocked was grouped by cause (a label on the item, a cause tag added on the episode in Flowgauge, or a dependency where one is recorded), and one cause accounted for the most blocked days. That is where the time went, whether or not anything is blocked right now. A few long episodes cost more than many short ones, and the same cause tends to come back until someone fixes it at the source.`,
    move: `The usual first move is to fix that one cause once rather than chase each blocked item as it appears, because removing a recurring cause frees every future item it would have stopped. Open the blocked episodes card, read how long each cause took to clear from shortest to longest, and pick the cause whose episodes ran longest, not just the most frequent one. Episodes with no cause sit together in one "no cause recorded" group; open that group and tag each episode with its cause, or add a cause label to each blocked item as the block happens, and the view sharpens. Override this when the top cause was a one-off that has already been removed, in which case look at the next group.`,
    citation: `Blocker Clustering, Klaus Leopold (collect blockers over a period, group by cause, study the range of time to resolve)`,
    requiredData: `A board read in the desktop app that carries each item's blocked history, so blocked episodes can be reconstructed, plus a cause per episode from a label, a tag added here, or a dependency where one is recorded; a CSV export carries only the current flag`,
  },
};

// The measures each Coach card's finding is built from, so an advisory limiting one marks the finding
// with a limitation chip (limitationChipHtml); a card not named here carries none.
/** @type {Record<string, LimitedMeasure[]>} */
const COACH_CARD_MEASURES = {
  multiModalLTD: ['lead-time'], sleBreachRisk: ['cycle-time'], agingBeyondSle: ['work-item-age', 'cycle-time'],
  wipCreep: ['wip'], throughputInstability: ['throughput'], demandOverCapability: ['throughput'],
  agingBlockerCluster: ['work-item-age'], lowFlowEfficiency: ['flow-efficiency'],
};

// ── Static explanation guides ───────────────────────────────────────────────
// The durable teaching layer behind short, glanceable tooltips. These are plain
// data, separate from COACH_CARDS: they never fire, never affect the badge, and
// remain available even when no detector has a finding. Every field is escaped at
// the render boundary in renderCoachPane. The optional `lens` names a COACH_LENSES
// target for the reading-pane footer's action, and is set ONLY where that chart
// actually explains the guide (see coachGuideFootHtml).
/** @type {CoachGuide[]} */
const COACH_GUIDES = [
  {
    id: 'filters',
    title: `Filters and settings`,
    summary: `Work-item filters scope delivery views. Epics use the full loaded dataset. Workflow settings still affect classification.`,
    sections: [
      {
        heading: `What each control changes`,
        paragraphs: [
          `Read each view’s scope. The Epics view keeps all loaded children so a filter cannot make an epic appear finished. Its status filters only change which epics you see.`,
          `The Epic Inspector can simulate adding or removing remaining children using that epic’s own delivery history. The list keeps the forecast for the loaded scope.`,
        ],
        bullets: [
          `Filters choose which items are counted by status, assignee, issue type, and label.`,
          `What counts as delivered sets the completion cutoff behind throughput, lead time, and forecasts.`,
          `Date range scopes charts unless a chart has its own date override.`,
          `Workflow stages map each status to To Do, Active, Wait, Done, or Abandoned.`,
        ],
      },
    ],
  },
  {
    id: 'delivered',
    title: `What counts as delivered`,
    summary: `The delivery rule decides which items count as finished work throughout the dashboard.`,
    sections: [
      {
        heading: `Choose the cutoff`,
        paragraphs: [
          `Every throughput, lead-time, cycle-time, and forecast result starts from this definition.`,
          `Abandoned and discarded work is excluded before the selected delivery rule is applied, even when it is in a Done status or has a resolution.`,
          `On a GitHub Project this rule is not used: an item counts as delivered when its issue is closed as completed without a wontfix or invalid label, or when it is still open and its card sits in a Done column, provided a completion date is on record.`,
        ],
        bullets: [
          `Status Category = Done is recommended. It counts non-cancelled work in Jira's Done category, whatever its resolution.`,
          `Resolution = Done counts only non-cancelled work resolved exactly Done, excluding values such as Won't Do, Duplicate, and Cannot Reproduce.`,
          `Resolution is set counts any non-cancelled resolved work.`,
          `Both is the strictest rule. It counts non-cancelled work only when it is in Jira's Done category and has a resolution.`,
        ],
      },
    ],
  },
  {
    id: 'abandoned',
    lens: 'abandoned',
    title: `Abandoned and discarded work`,
    summary: `Abandoned work started and was then cancelled. Discarded work was rejected before commitment.`,
    sections: [
      {
        heading: `Why the distinction matters`,
        paragraphs: [
          `Abandoned work consumed delivery capacity but produced no delivered value, so it is a flow leak worth investigating. Discarded work is healthy upstream filtering.`,
          `There is no credible industry benchmark for an acceptable abandonment rate. Read its trend and composition instead of treating one threshold as healthy.`,
          `The trend is split by count, not by time: dated completion and cancellation events are divided into equal earlier and later counts.`,
          `Abandoned and discarded work is counted, never timed. Kanban measures both as a count or a share of the work, and defines no duration for either.`,
        ],
        bullets: [
          `A rising trend can show that commitment is happening before work is ready.`,
          `Concentration in one issue type or label can point to a type-specific cause.`,
        ],
      },
      {
        heading: `How the dashboard classifies it`,
        paragraphs: [
          `When an item's status history, or its time in each status, is available, the dashboard checks whether the item ever entered an active stage. The fallback control only applies when neither is available.`,
        ],
        bullets: [
          `By name treats Won't Do and Cancelled as abandoned, and Discarded and Rejected as discarded.`,
          `Treat untraceable as discarded claims no waste that the data cannot prove.`,
          `Treat untraceable as abandoned counts every untraceable cancellation as waste.`,
        ],
      },
    ],
  },
  {
    id: 'date-range',
    title: `Date range`,
    summary: `The global date range scopes charts unless a chart has its own date override. Delivered and open work also use different dates.`,
    sections: [
      {
        heading: `How items enter the window`,
        paragraphs: [
          `Leave both dates blank to use all data. A narrow recent window can make work in progress or the backlog look emptier than it really is.`,
        ],
        bullets: [
          `Delivered items use the shared completion date: first entry into Done for transition and live data; snapshots use Resolved and fall back to Status Category Changed when needed.`,
          `Open items, whether in progress or still in the backlog, use Created.`,
          `If older open work seems missing, widen or clear the range.`,
        ],
      },
    ],
  },
  {
    id: 'delivery-level-work',
    title: `Delivery-level work`,
    summary: `Sub-tasks are pieces split off from a work item that is already counted, not separate deliveries.`,
    sections: [
      {
        heading: `Why the default excludes sub-tasks`,
        paragraphs: [
          `A sub-task breaks a story, task or bug into smaller pieces, so counting it beside its parent counts the same work twice and inflates throughput. Stories, tasks and bugs each count as one delivery. Leave the exclusion on unless your team delivers at the sub-task level.`,
        ],
        bullets: [
          `This setting affects every metric globally.`,
          `It is independent of the Issue Type filter.`,
          `A Snapshot saved while tasks were also left out reopens that way, and the filter bar says so.`,
        ],
      },
      {
        heading: `Parent items`,
        paragraphs: [
          `Parent items (Epics, Initiatives, and GitHub issues with sub-issues) are also left out by default, because they are done when their children are done; turn off “Exclude parent items (Epics)” in Filters and Settings to count them.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'cvd-palette',
    title: `Colour-blind-safe palette`,
    summary: `What the palette switch changes, and which cues stay on whatever you choose.`,
    sections: [
      {
        heading: `What it swaps`,
        paragraphs: [
          `The switch changes category colours separately from the percentile and application-state scales.`,
        ],
        bullets: [
          `Breakdown-lens series and workflow stages use an alternative category palette.`,
          `The green, amber and red percentile and application-state colours become an Okabe-Ito blue-to-orange scale. On percentile charts, blue is fast or safe and orange is slow or at risk.`,
        ],
      },
      {
        heading: `Cues that never depend on colour`,
        paragraphs: [
          `Colour is never the only signal in Flowgauge, in either palette. These stay on whatever you choose.`,
        ],
        bullets: [
          `Breakdown series carry distinct shapes.`,
          `Aging dots past the 95th percentile become diamonds.`,
          `Percentile lines carry their own text labels.`,
        ],
      },
    ],
  },
  {
    id: 'throughput',
    lens: 'throughput',
    title: `Throughput`,
    summary: `Throughput is the count of items delivered per period, never story points.`,
    sections: [
      {
        heading: `How to read the chart`,
        paragraphs: [
          `Each bar is the number of items delivered in that day or week. The line is the median of completed periods, which represents a typical period.`,
        ],
        bullets: [
          `A run of bars below the median means delivery is cooling.`,
          `One isolated tall bar suggests work is shipping in batches rather than as steady flow.`,
          `Click a bar to inspect the items delivered in that period.`,
          `With the breakdown set to Type, each bar is split by work type in the colours the Lead Time and Cycle Time charts use. Hiding a type with its chip removes it from the bars, the median and the moving average.`,
        ],
      },
      {
        heading: `What to do next`,
        paragraphs: [
          `When delivery is dropping, open Aging Work in Progress to find where work is stalling before asking people to start more.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'lead-time',
    ladder: 'lead',
    lens: 'scatter',
    title: `Lead Time`,
    summary: `Lead Time is the requester's wait from item creation to delivery: the full time on the calendar, nights and weekends included.`,
    sections: [
      {
        heading: `How to read it`,
        paragraphs: [
          `Each dot is one delivered item plotted on the day it finished. The distribution spine shows the 50th, 70th, 85th, 95th, and 98th percentiles. Bar height shows how many items fall in each time bucket.`,
          `In Kanban-method terminology, this is roughly Customer Lead Time.`,
        ],
        bullets: [
          `A tight percentile cluster suggests predictable delivery.`,
          `A wide gap toward the 95th or 98th percentile shows a heavy tail of slow outliers.`,
          `The 85th percentile is a safer planning bound than the median. The median is the typical case.`,
        ],
      },
      {
        heading: `Trace the slow items`,
        paragraphs: [
          `Click a point to inspect the item behind it, then look for a shared wait, dependency, work type, or other cause among the slowest items.`,
          `Delivered items use the shared completion date: first entry into Done for transition and live data; snapshots use Resolved and fall back to Status Category Changed when needed.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'cycle-time',
    ladder: 'cycle',
    title: `Cycle Time`,
    summary: `Cycle Time is the full time on the calendar from commitment to delivery, nights, weekends and waits in the middle included.`,
    sections: [
      {
        heading: `How to read it`,
        paragraphs: [
          `Each dot is one delivered item plotted on the day it finished. Percentile lines describe the spread of delivered work, and the distribution spine shows the same spread as 50th, 70th, 85th, 95th, and 98th percentile markers.`,
          `In Kanban-method terminology, this is roughly System Lead Time.`,
        ],
        bullets: [
          `A tight cluster suggests predictable, controllable delivery.`,
          `A widening spread or rising trend means the work the team controls is becoming less predictable.`,
          `The 85th percentile is a safer planning bound. The median is the typical case.`,
        ],
      },
      {
        heading: `Why another report can show a lower number`,
        paragraphs: [
          `Flowgauge runs one clock from work start to delivery, so intermediate waits count. The markers are percentiles, not averages.`,
          `Another report may count only the columns selected in it and headline a rolling average. The two answer different questions.`,
        ],
        jiraParagraphs: [
          `Flowgauge runs one clock from work start to delivery, so intermediate waits count. The markers are percentiles, not averages.`,
          `Jira's Control Chart adds only the board columns selected in that report and headlines a rolling average. The two tools answer different questions.`,
        ],
        bullets: [
          `If waiting dominates Cycle Time, classify buffer columns as Wait in the stage editor so Wait Time and Flow Efficiency can show that share.`,
        ],
      },
    ],
  },
  {
    id: 'calendar-days',
    lens: 'aging',
    title: `Weekends and nights count`,
    summary: `Flowgauge counts every day an item takes, including nights, weekends and holidays. It never removes them.`,
    sections: [
      {
        heading: `Why`,
        paragraphs: [
          `The person waiting for the work waits through the weekend too. Ten calendar days is what they experienced, even if the team worked only six of them. Every established flow-metrics method measures it this way, and so do the forecasts in this dashboard: a promise like "85% of items within 10 days" only holds if the 10 days are counted the same way the history was.`,
        ],
        bullets: [],
      },
      {
        heading: `"But it only looks slow because of the weekend."`,
        paragraphs: [
          `Maybe, but you do not need to change the clock to find out. Look at the Aging chart. Every item that finished before also sat through weekends, so the dashed lines already have weekends baked in. An item sitting below the 85th percentile line is taking no longer than most work does. Once it crosses that line it is older than 85% of everything you delivered, weekend or not, and that is the moment to ask what is holding it up. The Blocked tile tells you if someone has flagged it.`,
        ],
        bullets: [],
      },
      {
        heading: `Why some other tools offer a weekend switch`,
        paragraphs: [
          `Time-tracking apps let you hide non-working hours so a task that spans a weekend does not look like three days of work. That is a fair question for tracking effort, but it is a different question from how long your requesters wait, and answering it would change the meaning of every number on this page. Flowgauge keeps to the one that predicts delivery.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'cfd',
    lens: 'cfd',
    title: `Cumulative Flow Diagram`,
    summary: `The Cumulative Flow Diagram shows how created work is distributed across the workflow over time.`,
    sections: [
      {
        heading: `How to read detailed history`,
        paragraphs: [
          `The top edge is the created envelope. Read the legend to separate backlog, active work and waits, delivered work and cancelled work. Each band's width is its reconstructed count. Backlog can include work returned after it started.`,
          `Backward moves revise earlier bands using the latest valid stage entries; this is not a daily occupancy log. Unrecorded spans carry the last known band. Delivery dates keep the dashboard's first-Done rule, while commitment and Cycle Time keep their original clocks.`,
        ],
        bullets: [
          `The slope of the top edge is the arrival rate.`,
          `A growing active or wait band can point to work accumulating at that stage.`,
          `The Done band's growth describes deliveries; a bottom Cancelled band describes cancellations, so the bottom edge is not always delivery.`,
        ],
      },
      {
        heading: `When only two bands are available`,
        paragraphs: [
          `The two-band view is the recorded Created-minus-departures envelope, including backlog. Its departure dates can include stale resolutions on reopened Jira work and closed GitHub outcomes that count as neither completion nor cancellation. This envelope can therefore differ from current unfinished work. Check detailed history or the current board to see what is unfinished now.`,
          `A widening envelope means created work is outpacing recorded departures. Check the current board, then open Aging Work in Progress to find work that needs attention before starting more.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'aging-wip',
    lens: 'aging',
    title: `Aging Work in Progress`,
    summary: `Aging Work in Progress compares unfinished items with how long delivered work took.`,
    sections: [
      {
        heading: `How to read it`,
        paragraphs: [
          `Each dot is one in-flight item. Its column is its current workflow stage and its height is the number of days since work started, with waits included.`,
        ],
        bullets: [
          `Dashed lines show the 50th, 85th, and 95th percentiles of delivered work.`,
          `Risk colour is green below the 50th percentile, yellow-green from the 50th to below the 85th, amber at or above the 85th, and red at or above the 95th.`,
          `When Cycle Time is unavailable there are no dashed lines and no risk colours: a dot with a known work start takes one plain colour, and the note under the chart says why and what to do.`,
          `Grey dots have no known work start, so they use calendar age as an estimate.`,
          `Unplaced items do not map to an in-progress stage and should be fixed in the stage editor.`,
        ],
      },
      {
        heading: `What to act on`,
        paragraphs: [
          `Items above the 85th percentile are older than 85% of delivered work. Escalate, unblock, or split them. A pile-up in one column points to a bottleneck in that stage.`,
        ],
        bullets: [
          `Wondering whether an item is stuck or just sat over a weekend? The dashed lines already include weekends, so the crossing is what matters. See "Weekends and nights count".`,
        ],
      },
    ],
  },
  {
    id: 'monte-carlo',
    title: `Monte Carlo forecast`,
    summary: `The forecast replays your own delivery history thousands of times and reports a range with odds.`,
    sections: [
      {
        heading: `How to read it`,
        paragraphs: [
          `The bars show the simulated outcomes. Each result row and dashed line marks a confidence level.`,
        ],
        bullets: [
          `Use the 85th or 95th percentile for a date you cannot afford to miss.`,
          `Use the 50th percentile only as a rough internal guess.`,
          `Choose confidence by the cost of missing, not by the most hopeful result.`,
        ],
      },
    ],
  },
  {
    id: 'split-rate',
    title: `Forecast split rate`,
    summary: `The split rate models the possibility that backlog items grow into more work during delivery.`,
    sections: [
      {
        heading: `What the setting changes`,
        paragraphs: [
          `Each simulation can inflate the backlog by a factor drawn from the selected range, which widens the When forecast.`,
        ],
        bullets: [
          `Light uses a smaller growth range.`,
          `Typical uses a wider growth range.`,
          `No split forecasts the scope exactly as entered.`,
          `Any growth setting marks the result as a what-if and affects only the When forecast.`,
        ],
      },
    ],
  },
  {
    id: 'net-flow',
    title: `Net Flow`,
    summary: `Net Flow compares the delivery rate with the arrival rate over recent periods.`,
    sections: [
      {
        heading: `How to interpret the ratio`,
        paragraphs: [
          `The value is delivery rate as a share of arrival rate. The sparkline shows both rates and helps reveal crossings.`,
        ],
        bullets: [
          `Persistently under 100% means work is piling up faster than the team clears it.`,
          `Around 100% means arrivals and deliveries are balanced.`,
          `Over 100% means delivery is outpacing arrivals and the backlog is draining.`,
        ],
      },
      {
        heading: `What to ask next`,
        paragraphs: [
          `When the ratio stays under 100%, ask whether intake is sustainable. When it is balanced, focus on predictability and quality rather than chasing more volume. When the backlog is draining, consider improvement work or new commitment.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'flow-efficiency',
    title: `Flow Efficiency`,
    summary: `Flow Efficiency is Active Time divided by Cycle Time across completed items.`,
    sections: [
      {
        heading: `What it reveals`,
        paragraphs: [
          `Active Time is time in hands-on statuses. Cycle Time runs from work start to delivery and includes waiting. Low or falling Flow Efficiency means queues and handoffs, rather than effort, are setting delivery speed.`,
        ],
        bullets: [
          `Knowledge work often runs at 15% to 40% Flow Efficiency.`,
          `Under 10% means items spend almost all their in-process time waiting.`,
          `Find the wait rather than adding more hands.`,
          `Trend changes use percentage points. A move from 20% to 24% is 4 percentage points, not 4%.`,
        ],
      },
      {
        heading: `Data limits`,
        paragraphs: [
          `Flow Efficiency needs computable Cycle Time and Active Time. Transition imports can be unavailable when too few completed items have computable Cycle Time from timelines. Snapshot imports can be unavailable when [CHART] Time in Status is missing or coverage is too thin.`,
          `On transition imports, review and test queues count as active until they are classified as Wait in the stage editor, so the result can read optimistically high.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'sle',
    title: `Service Level Expectation`,
    summary: `A Service Level Expectation is an evidence-based delivery promise derived from historical Cycle Time.`,
    sections: [
      {
        heading: `How to read it`,
        paragraphs: [
          `Read an expectation such as 85% within 12 days as: 85% of items finished within 12 days of starting work.`,
        ],
        bullets: [
          `Higher confidence gives a safer, longer quote that fewer items will exceed.`,
          `Lower confidence gives a tighter quote that more items will miss.`,
          `Choose confidence by how you will be held accountable for a miss.`,
        ],
      },
      {
        heading: `Availability`,
        paragraphs: [
          `The expectation needs enough delivered items with computable Cycle Time. It does not fall back to Lead Time when Cycle Time is unavailable.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'wait-time',
    title: `Wait Time`,
    summary: `Wait Time is the in-process time an item spent waiting rather than being worked on.`,
    sections: [
      {
        heading: `How it is calculated`,
        paragraphs: [
          `For each delivered item, Wait Time is Cycle Time minus Active Time. The tile reports the median across computable items.`,
          `This is the time-based twin of Flow Efficiency. Flow Efficiency shows the active share as a percentage, while Wait Time shows the waiting as time.`,
        ],
        bullets: [
          `Only time in Wait-category columns and mid-flow returns to To Do count as waiting.`,
          `Waiting for review is a Wait stage. In Review remains Active when someone is actively reviewing.`,
          `The percentage of Lead tag shows how much of the requester's total wait this in-process waiting explains.`,
        ],
      },
      {
        heading: `Transition-import caveat`,
        paragraphs: [
          `Intermediate statuses default to Active until you classify them as Wait in the stage editor, so Wait Time can initially read optimistically low.`,
        ],
        bullets: [],
      },
    ],
  },
  {
    id: 'reopened',
    title: `Reopened work`,
    summary: `Reopened measures delivered items that later left a Done status, a form of rework.`,
    sections: [
      {
        heading: `What counts`,
        paragraphs: [
          `An item counts when it transitions out of Done after first reaching Done. Same-instant bulk-edit round trips are excluded. The denominator is delivered items in the current filter.`,
        ],
        bullets: [
          `Reopen loops often point to escaped defects or premature sign-off.`,
          `Cycle Time stops at first delivery, so later reopen loops do not extend it. Reopened reports that post-delivery rework separately.`,
          `There is no credible industry threshold. Judge reopened work by trend and composition.`,
        ],
      },
      {
        heading: `Data limits`,
        paragraphs: [
          `Reopened work is available only from transition history. A snapshot cannot honestly reconstruct items that once left Done and later returned.`,
        ],
        bullets: [],
      },
    ],
  },
];

// Own-key validation gate for the persisted guide selection (flowDash.coachGuideSel).
// A Set, never a plain object: a hostile persisted id ('__proto__', 'constructor')
// resolves through Object.prototype on an obj[value] lookup.
const COACH_GUIDE_IDS = new Set(COACH_GUIDES.map(g => g.id));

// Guide groups, in index order, each listing its guides in reading order. This registry is
// the SINGLE source of truth for both membership and order: the design orders within a group
// deliberately (Speed reads lead -> cycle -> wait -> flow efficiency -> weekends and nights count), which is not the order
// COACH_GUIDES happens to be declared in, so a per-guide `group` field would be a second
// declaration of the same fact that only a test could police.
// These keys deliberately REUSE the KPI cluster names in DEFAULT_LAYOUT.clusterOrder but do
// NOT reproduce that clustering: the KPI row files Lead, Cycle and Wait under Predictability
// and Throughput under Speed, while the guides read Lead/Cycle/Wait/Flow Efficiency as Speed
// and Throughput as Volume. The guides group by the question the metric answers; the KPI row
// groups by the headline it feeds. Do not "correct" one to match the other without deciding
// which is right, and do not claim here that they mirror each other, because they do not.
// Forecast is its own group because Monte Carlo and split rate answer "when", not "can we
// keep the promise". Setup and scope renders last: it explains what the dashboard counts.
const COACH_GUIDE_GROUPS = [
  { key: 'predictability', label: `Predictability`,   guides: ['sle', 'aging-wip', 'cfd'], sub: `Can we keep the promise?` },
  { key: 'forecast',       label: `Forecast`,         guides: ['monte-carlo', 'split-rate'], sub: `When will it be done?` },
  { key: 'volume',         label: `Volume`,           guides: ['throughput', 'net-flow'], sub: `How much is moving?` },
  { key: 'speed',          label: `Speed`,            guides: ['lead-time', 'cycle-time', 'wait-time', 'flow-efficiency', 'calendar-days'], sub: `How long does it take?` },
  { key: 'waste',          label: `Waste`,            guides: ['abandoned', 'reopened'], sub: `What did not deliver?` },
  { key: 'setup',          label: `Setup and scope`,  guides: ['filters', 'delivered', 'date-range', 'delivery-level-work', 'cvd-palette'], sub: `What the dashboard counts` },
];
// Maps rather than plain objects for the ordinary reason: they are keyed lookups. No
// untrusted value reaches them (the persisted id is gated by COACH_GUIDE_IDS before use),
// so this is convention, not the own-key defence.
const COACH_GROUP_OF = new Map(
  COACH_GUIDE_GROUPS.flatMap(group => group.guides.map(id => [id, group.key])),
);
const COACH_GROUP_LABELS = new Map(COACH_GUIDE_GROUPS.map(g => [g.key, g.label]));
const COACH_GROUP_GUIDES = new Map(COACH_GUIDE_GROUPS.map(g => [g.key, g.guides]));
// Fail loud, never vanish: a guide added later and left out of every group above still
// renders, in a visible bucket the group-membership spec asserts is empty.
const COACH_UNGROUPED = { key: 'ungrouped', label: `Ungrouped` };
// One accessor owns which guides are in a group, so the index and the footer can never
// disagree about the fail-loud Ungrouped bucket. A registry group answers from the registry;
// Ungrouped is by definition everything the registry does not claim.
/** @param {string} key @returns {CoachGuide[]} */
function coachGroupGuides(key) {
  const ids = COACH_GROUP_GUIDES.get(key);
  // Returns guides, not ids: the Ungrouped branch must read COACH_GUIDES directly, because a
  // guide the registry has never seen is by definition not in the by-id map built beside it.
  return ids
    ? /** @type {CoachGuide[]} */ (ids.map(id => COACH_GUIDE_BY_ID.get(id)).filter(Boolean))
    : COACH_GUIDES.filter(guide => !COACH_GROUP_OF.has(guide.id));
}

/** @param {CoachGuide} guide */
function coachGuideGroup(guide) {
  return COACH_GROUP_OF.get(guide.id) || COACH_UNGROUPED.key;
}
/** @param {string} key */
function coachGroupLabel(key) {
  return key === COACH_UNGROUPED.key ? COACH_UNGROUPED.label : COACH_GROUP_LABELS.get(key);
}
// Sub-lines are the question each group answers. They appear in the narrow accordion's group
// headers only; the wide index labels stand alone.
const COACH_GROUP_SUBS = new Map(COACH_GUIDE_GROUPS.map(g => [g.key, g.sub]));
/** @param {string} key */
function coachGroupSub(key) {
  return COACH_GROUP_SUBS.get(key) || '';
}
// A Map for the same own-key reason as COACH_GUIDE_IDS: the index filter and the index
// emitter both resolve a guide from an id read off the DOM.
const COACH_GUIDE_BY_ID = new Map(COACH_GUIDES.map(g => [g.id, g]));

// Reading-pane footer: the dashboard action, then the related-guides line.
// The action ships only where `lens` names an existing COACH_LENSES target, which is six of
// the nineteen. Of the rest, five explain settings rather than charts and the others would
// need routing entries invented, which is out of scope. coachGoToLens falls back to the scatter for a lens it does not know, so rendering the
// button regardless would send the colour-blind-palette reader to the Lead Time scatter, which
// explains nothing about what they were reading. Absence is the honest state.
// Siblings read in the index's group order, so the line matches the column the reader just
// used; the fail-loud ungrouped bucket has no registry entry and falls back to source order.
/** @param {CoachGuide} guide @returns {SafeHtml} */
function coachGuideFootHtml(guide) {
  const key = coachGuideGroup(guide);
  // Same response to a stale registry id in both halves: skip it. Reading `.title` off an
  // unresolved id here would throw and take the whole pane down, while the index quietly
  // drops it — one corrupt-registry condition must not have two different outcomes.
  const siblings = coachGroupGuides(key)
    .filter(sibling => sibling.id !== guide.id)
    .map(sibling => sibling.title);
  return html`<div class="coach-guide-foot">${guide.lens
    ? html`<button type="button" class="btn btn-ghost coach-act" data-coach-lens="${guide.lens}">Show me on the dashboard</button>`
    : ''}${
    // No siblings means no sentence, rather than a dangling "Also in Ungrouped:".
    siblings.length
      ? html`<p class="coach-guide-related">Also in ${coachGroupLabel(key)}: ${siblings.join(', ')}</p>`
      : ''}</div>`;
}

// The Jira comparison shows only with no GitHub source loaded, the same rule as the Cycle Time info link label.
/** @param {CoachGuideSection} section @returns {string[]} */
function coachGuideParagraphs(section) {
  return section.jiraParagraphs && !(state.githubProject || state.githubRepository) ? section.jiraParagraphs : section.paragraphs;
}

// One guide article, emitted identically by both Guides shapes (the wide two-column library
// and the narrow accordion), so the .coach-guide / .coach-guide-body contract every deep-link
// spec rests on never depends on the viewport. `hidden` applies in the library only, where all
// but the selected article are collapsed out; the accordion shows every article in its group.
/** @param {CoachGuide} guide @param {boolean} hidden @returns {SafeHtml} */
function coachGuideArticleHtml(guide, hidden) {
  return html`${[
    html`<article class="coach-guide" data-coach-guide-id="${guide.id}"${hidden ? ' hidden' : ''}>`,
    html`<div class="coach-guide-lead">`,
    html`<div class="coach-guide-eyebrow">${coachGroupLabel(coachGuideGroup(guide))}</div>`,
    html`<h3 class="coach-guide-title">${guide.title}</h3>`,
    html`<p class="coach-guide-summary">${guide.summary}</p>`,
    html`</div>`,
    html`<div class="coach-guide-body">`,
    guide.sections.map(section => html`${[
      html`<section class="coach-guide-section">`,
      html`<h4>${section.heading}</h4>`,
      coachGuideParagraphs(section).map(paragraph => html`<p>${paragraph}</p>`),
      section.bullets.length
        ? html`<ul>${section.bullets.map(bullet => html`<li>${bullet}</li>`)}</ul>`
        : '',
      html`</section>`,
    ]}`),
    guide.ladder ? percentileLadderHtml(guide.ladder) : '',
    coachGuideFootHtml(guide),
    html`</div>`,
    html`</article>`,
  ]}`;
}

// The index filter's query. Transient by design and NEVER persisted: a stored query would
// silently hide guides on a later visit. It is only ever compared against COACH_GUIDES data
// and is never written into markup, which is why filtering re-renders the index in place
// instead of re-emitting the <input> with a value attribute.
const coachGuideIndex = { filterQuery: '' };

// Index-only filter: toggles `hidden` on the existing nav buttons and group blocks, so the
// input keeps its own value, focus and caret while typing. Matching is case-insensitive
// substring against the guide's title + summary from the DATA, never the DOM. A group whose
// every guide is filtered out is hidden entirely, its header with it. The reading pane is
// deliberately untouched: a guide filtered out of the index stays selected and displayed, so
// the pane never blanks mid-keystroke.
/** @param {HTMLElement} pane */
function applyCoachGuideFilter(pane) {
  const query = coachGuideIndex.filterQuery.trim().toLowerCase();
  let total = 0;
  /** @type {NodeListOf<HTMLElement>} */ (pane.querySelectorAll('.coach-index-group')).forEach(group => {
    let matches = 0;
    /** @type {NodeListOf<HTMLElement>} */ (group.querySelectorAll('.coach-guide-nav')).forEach(btn => {
      const guide = COACH_GUIDE_BY_ID.get(/** @type {string} */ (btn.dataset.coachGuideId));
      const hit = !query || (!!guide && `${guide.title} ${guide.summary}`.toLowerCase().includes(query));
      btn.hidden = !hit;
      if (hit) matches += 1;
    });
    group.hidden = matches === 0;
    total += matches;
  });
  // Never a silently blank surface: say why it is empty and what to do about it. The status is
  // always rendered and only its text changes, so a screen reader already holds it when the
  // message arrives.
  const empty = pane.querySelector('.coach-index-empty');
  if (empty) empty.textContent = total > 0 ? '' : `No guide matches that filter. Clear it to see all ${COACH_GUIDES.length} guides.`;
}

// Card lookup — the single accessor renderCoachPane and scripts/lib/coach-cards.test.mjs both use.
/** @param {string} id @returns {CoachCard|null} */
function getCoachCard(id) { return COACH_CARDS[id] || null; }

// ── Planned detectors — honest roadmap preview, NEVER fired figures ──────────
// The reusable "designed but not yet built" slot. When a future detector is planned
// it gets a row here: a title + a plain description of what it WILL watch for, with NO
// numbers and NO severity (a not-yet-firing card must never show a figure or an Act/Watch
// badge — that would be a fabricated signal). `watches` copy follows the same IP firewall
// as COACH_CARDS (no KU marks/vocabulary, no em dashes). When a detector ships it moves into
// COACH_CARDS. CURRENTLY EMPTY: every detector (the 11 cards) has shipped, so
// renderCoachPane hides the whole "Planned next" section while this is empty.
/** @type {{title: string, watches: string}[]} */
const COACH_PLANNED = [];

// ── Layer 1 — the registry: run every detector, return the FIRED signals ────
// Each entry is { cardId, signal, severity }. Severity is graded off the signal
// where the detector carries a level (throughput instability, demand band), else
// the card's static severity. Result is ordered alerts-before-warns (stable), so
// the most urgent insight sits at the top. Pure-over-state: reads state.filtered
// via the detectors; no DOM. Cheap enough to run every refresh() for the badge.
// (Also driven directly by scripts/lib/coach-cards.test.mjs.)
/** @returns {CoachEntry[]} */
function runCoachDetectors() {
  /** @type {CoachEntry[]} */
  const out = [];
  // Severity defaults to the card's static severity; the two LEVEL-bearing detectors
  // (throughput instability, demand band) pass an explicit override graded off the signal.
  /** @template {keyof CoachSignals} K @param {K} cardId @param {CoachSignals[K]} signal @param {string} [severity] */
  const fired = (cardId, signal, severity) => out.push(/** @type {CoachEntry} */ ({ cardId, signal, severity: severity || /** @type {CoachCard} */ (getCoachCard(cardId)).severity }));

  // multiModalLTD — distribution shape (bimodal or heavy-tail); null unless firing.
  const mm = computeMultiModalLTD(state.filtered);
  if (mm && mm.fires) fired('multiModalLTD', mm);

  // sleBreachRisk — frozen-baseline attainment drift. No target opts => the data-derived
  // baseline (see the contract note in the header banner).
  const sle = state.githubRepository ? null : computeSleBreachRisk(state.filtered, { windowDays: /** @type {number} */ (state.trendWindowDays) });
  if (sle && sle.fires) fired('sleBreachRisk', sle);

  // agingBeyondSle — in-flight items past the 85th/95th cycle-time percentile (the SAME
  // bands the aging chart draws). Level-bearing: alert when any item has crossed p95, else warn.
  const ag = state.githubRepository ? null : computeAgingBeyondSle(state.filtered);
  if (ag && ag.fires) fired('agingBeyondSle', ag, ag.act > 0 ? 'alert' : 'warn');

  // agingBlockerCluster — flagged WIP standing >= 14 days, clustered by cause. Static 'alert'
  // (the card's severity): a flagged AND 14-day-standing item is a real fire by construction.
  const bc = state.githubRepository ? null : computeBlockerClusters(state.filtered);
  if (bc && bc.fires) fired('agingBlockerCluster', bc);

  // lowFlowEfficiency — Flow Efficiency below 15% (the SAME aggregate the FE tile shows; no
  // rows arg — it reads the global completed cohort the tile reads). Level-bearing: alert
  // below 10% (Act), else warn (Watch).
  const fe = state.githubRepository ? null : computeFlowEfficiency();
  if (fe && fe.fires) fired('lowFlowEfficiency', fe, fe.level === 'act' ? 'alert' : 'warn');

  // failureDemandSpike — rising failure-demand intake share (detector is computeFailureDemand).
  const fd = computeFailureDemand(state.filtered, { windowDays: /** @type {number} */ (state.trendWindowDays) });
  if (fd && fd.fires) fired('failureDemandSpike', fd);

  // wipCreep — CFD WIP-creep signal (also the "sustained" half of demandOverCapability).
  const cfd = /** @type {CfdDysfunctionResult|null} */ (state.githubRepository ? null : computeAdvisory('cfd-dysfunction'));
  const wc = cfd && cfd.signals.find(s => s.kind === 'wip-creep');
  if (wc) fired('wipCreep', wc);

  // throughputInstability — weekly CoV over the WHOLE filtered delivery (not the
  // MC forecast group/window). 'variable' = watch, 'unstable'/'stalled' = act.
  const stab = computeWeeklyThroughputStability(buildMCPoolCounts(getCompleted(), 'day', null));
  if (stab && (stab.level === 'variable' || stab.level === 'unstable' || stab.level === 'stalled')) {
    fired('throughputInstability', stab, stab.level === 'variable' ? 'warn' : 'alert');
  }

  // demandOverCapability — band red/amber AND a concurrent wip-creep signal (sustained).
  const dc = computeDemandCapability();
  if (dc && (dc.band === 'red' || dc.band === 'amber') && wc) {
    fired('demandOverCapability', dc, dc.band === 'amber' ? 'warn' : 'alert');
  }

  // postCommitAbandon — abandoned-after-commitment with structure (primary != none).
  const ab = state.githubRepository ? null : computeAbandonedSignals(state.filtered);
  // `primary` is availability not badness; trend computes at 0 cancellations,
  // so gate on count>0 (matches the tile).
  if (ab && ab.count > 0 && ab.primary && ab.primary !== 'none') fired('postCommitAbandon', ab);

  // blockerClusteringCost — the costliest cause over the blocked-episodes card's own window
  // (live path only; null on every CSV path). Reads state.filteredNoDate, never
  // state.filtered: the card's window replaces the global date filter, and the detector
  // must cluster exactly the rows the card clusters so the two cannot disagree.
  const bcc = state.githubRepository ? null : computeBlockerClusteringCost(state.filteredNoDate);
  if (bcc) fired('blockerClusteringCost', bcc);

  // Alerts before warns; stable within a tier (modern V8 Array.sort is stable).
  out.sort((a, b) => (a.severity === 'alert' ? 0 : 1) - (b.severity === 'alert' ? 0 : 1));
  return out;
}

// A Coach sentence names a duration in hours with one decimal, or in whole days.
/** @param {number} v @param {DurationUnit} unit @returns {string} */
function coachDuration(v, unit) {
  return (unit === 'hours' ? fmtDuration(v, 'hours') : Math.round(v)) + ` ${unit}`;
}

// ── Shared finding detail from the signal ──────────────────────────────────
// Returns a PLAIN-TEXT detail line built from the signal's own fields (every figure
// comes from the signal; nothing is invented). It returns plain text, NOT HTML — the
// render boundary (renderCoachPane, through coachFindingHtml) escapes the whole line, so any user-derived
// field (today only composition.key) is escaped there in one consistent choke point.
/** @param {string} cardId @param {CoachSignal} signal @returns {string} */
function coachSignalDetail(cardId, signal) {
  const per = (signal && /** @type {{period?: unknown}} */ (signal).period === 'week') ? 'week' : 'day';
  switch (cardId) {
    case 'multiModalLTD': {
      const s = /** @type {CoachSignals['multiModalLTD']} */ (signal);
      if (s.primary === 'bimodal') {
        return `Your delivered lead times form ${s.bimodal.modeCount} separate groups instead of one, so a single average hides the split.`;
      }
      const ratio = (s.heavyTail.tailRatio != null) ? s.heavyTail.tailRatio.toFixed(1) : '?';
      const unit = durationDisplayUnit(getLeadTimeSeries().series);
      return `About ${s.heavyTail.tailCount} items sit far out in the tail: the slowest finish around ${coachDuration(s.p95, unit)}, roughly ${ratio} times your median of ${coachDuration(s.p50, unit)}.`;
    }
    case 'sleBreachRisk': {
      const s = /** @type {CoachSignals['sleBreachRisk']} */ (signal);
      return `Items finishing within ${s.targetDays} ${s.targetDays === 1 ? 'day' : 'days'} fell from ${Math.round(s.priorAttainment)}% to ${Math.round(s.currAttainment)}% of completed work over recent ${per}s. Your target is ${s.targetPct}%.`;
    }
    case 'agingBeyondSle':
      return agingBeyondSleDetail(/** @type {AgingBeyondSlePresentation} */ (signal));
    case 'agingBlockerCluster': {
      const s = /** @type {CoachSignals['agingBlockerCluster']} */ (signal);
      const noun = s.clusterBy === 'label' ? 'cause' : 'status';
      let line = `${s.standingCount} blocked ${s.standingCount === 1 ? 'item has' : 'items have'} been in progress ${s.standingDays}+ days`;
      if (s.top) {
        // s.top.key is user data (label/status); coachSignalDetail returns PLAIN TEXT and
        // renderCoachPane escapes the whole line at the render boundary (the one choke point).
        line += `. The biggest ${noun} cluster is ${String(s.top.key)} (${s.top.count} ${s.top.count === 1 ? 'item' : 'items'}`;
        if (s.rankBy === 'days-blocked' && s.top.days != null) line += `, ${Math.round(s.top.days)} days blocked`;
        line += `)`;
      }
      line += `. The oldest has been open about ${Math.round(s.oldest)} days.`;
      return line;
    }
    case 'lowFlowEfficiency': {
      const s = /** @type {CoachSignals['lowFlowEfficiency']} */ (signal);
      return `Only ${Math.round(s.pct)}% of the time from work start to delivery was spent actively working; the rest was waiting. Healthy is around ${s.healthy}% or more. Across ${s.n} completed items.`;
    }
    case 'failureDemandSpike': {
      const s = /** @type {CoachSignals['failureDemandSpike']} */ (signal);
      return `Bugs, defects and incidents rose from ${Math.round(s.priorShare)}% to ${Math.round(s.currShare)}% of new work over recent ${per}s.`;
    }
    case 'wipCreep': {
      const s = /** @type {CoachSignals['wipCreep']} */ (signal);
      return `Recorded flow balance climbed from about ${s.startWip} to ${s.endWip} items over the last ${s.days} days and held there. This balance includes backlog. Old resolution dates can exclude reopened work, and other closed outcomes can also leave the balance. Check the current board before treating it as unfinished work.`;
    }
    case 'throughputInstability': {
      const s = /** @type {CoachSignals['throughputInstability']} */ (signal);
      if (s.level === 'stalled') return `No items have completed in the recent weeks, so the delivery rate cannot be forecast.`;
      const article = /^[aeiou]/i.test(String(s.level)) ? 'an' : 'a';   // "an unstable" / "a variable"
      return `Your weekly delivery rate varies by about ${s.pct}% from week to week (${article} ${s.level} process).`;
    }
    case 'demandOverCapability': {
      const s = /** @type {CoachSignals['demandOverCapability']} */ (signal);
      return `Work is arriving at about ${s.arrivalRate.toFixed(1)} items per ${per} but finishing at about ${s.throughputRate.toFixed(1)} per ${per}, and recorded flow balance is climbing. This balance includes backlog and can exclude reopened work with old resolution dates or other closed outcomes. Check the current board before treating it as unfinished work.`;
    }
    case 'postCommitAbandon': {
      const s = /** @type {CoachSignals['postCommitAbandon']} */ (signal);
      const scope = (s.rate != null) ? `${Math.round(s.rate)}% of committed work` : `${s.count} items`;
      let extra = '';
      if (s.primary === 'composition' && s.composition) {
        // Raw key (user data): coachSignalDetail returns PLAIN TEXT; renderCoachPane escapes
        // the whole detail line at the render boundary (the single choke point — see below).
        extra = ` Most are ${String(s.composition.key)} (${Math.round(s.composition.share)}% of the abandoned items).`;
      } else if (s.primary === 'trend' && s.trend) {
        const dir = s.trend.direction === 'up' ? 'rising' : s.trend.direction === 'down' ? 'falling' : 'steady';
        extra = ` The trend is ${dir}.`;
      }
      return `${s.count} started items were cancelled after commitment (${scope}).${extra}`;
    }
    case 'blockerClusteringCost': {
      const s = /** @type {CoachSignals['blockerClusteringCost']} */ (signal);
      // The window comes from the signal (the card's own bounds), not from state, so the
      // line is a function of the signal alone. Episodes are measured in full, so the
      // wording is "touched", never "in the window". s.top.key is user data (a label):
      // plain text here, escaped at the render boundary.
      const w = s.window || {};
      const fmt = (/** @type {number|string|Date} */ x) => formatScopeDate(new Date(x));
      const span = (w.from || w.to)
        ? `${w.from ? fmt(w.from) : 'the earliest record'} to ${w.to ? fmt(w.to) : 'the latest pull'}`
        : 'all time';
      return `Blocked episodes that touched ${span} cost ${Math.round(s.episodeDaysTotal)} days across ${plural(s.episodeCount, 'episode')}. `
        + `The costliest cause was ${String(s.top.key)}: ${plural(s.top.count, 'episode')}, ${Math.round(s.top.totalDays)} days blocked, longest ${Math.round(s.top.longest)} days.`;
    }
    default:
      return '';
  }
}

// Move-link lenses: each names the tab to open, the CHART element to scroll to (so the
// move lands ON the evidence, not a blind tab switch), and an optional breakdown lens to set. `target`s are canvas/element ids in the
// matching tab. A lens with no table entry falls back to the scatter (Now).
/** @type {Record<string, CoachLens>} */
const COACH_LENSES = {
  // A target is the chart's card, never its canvas or holder, because an empty chart hides its holder.
  breakdown:  { tab: 'now',  target: 'leadTimeCard', breakdown: 'type' },
  scatter:    { tab: 'now',  target: 'leadTimeCard' },
  cfd:        { tab: 'now',  target: 'cfdCard' },
  quality:    { tab: 'now',  target: 'bugCardBody' },
  throughput: { tab: 'now',  target: 'throughputCard' },
  aging:      { tab: 'risk', target: 'agingCard' },
  abandoned:  { tab: 'risk', target: 'abandonedCard' },
  blockers:   { tab: 'risk', target: 'blockerClusterCard' },
  blockerClustering: { tab: 'risk', target: 'blockerClusteringCard' },
};

// Resolve the move-link (label + lens) for a fired signal. multiModalLTD varies by
// its `primary` (bimodal -> split by type; heavy-tail -> the scatter); every other
// card has a fixed routing into the lens table above.
/** @param {CoachEntry} entry @returns {{label: string, lens: string}} */
function coachMoveFor(entry) {
  if (entry.cardId === 'multiModalLTD') {
    return entry.signal.primary === 'bimodal'
      ? { label: 'Split by issue type', lens: 'breakdown' }
      : { label: 'See the slowest items', lens: 'scatter' };
  }
  switch (entry.cardId) {
    case 'sleBreachRisk': return { label: 'Investigate the aging work', lens: 'aging' };
    case 'agingBeyondSle': return { label: 'See the aging items', lens: 'aging' };
    case 'agingBlockerCluster': return { label: 'Work the standing list', lens: 'blockers' };
    case 'lowFlowEfficiency': return { label: 'See where work waits', lens: 'cfd' };
    case 'failureDemandSpike': return { label: 'See the bug-quality cluster', lens: 'quality' };
    case 'wipCreep': return { label: 'Open the cumulative flow', lens: 'cfd' };
    case 'throughputInstability': return { label: 'See your delivery rate', lens: 'throughput' };
    case 'demandOverCapability': return { label: 'See demand and delivery', lens: 'throughput' };
    case 'postCommitAbandon': return { label: 'Open abandoned work', lens: 'abandoned' };
    case 'blockerClusteringCost': return { label: 'See the blocked episodes', lens: 'blockerClustering' };
    default: return { label: 'Open the dashboard', lens: 'scatter' };
  }
}

// Move-link navigation: switch to the lens's tab (setting the breakdown lens first when the
// lens asks for it — mirroring the #breakdownToggle click handler in 11-rendering.js so the
// toggle + legend + MC group stay in sync), let applyActiveTab() do the single re-render that
// MOUNTS that tab's charts, then scroll the target chart into view so the move lands on the
// evidence.
/** @param {string} lens */
function coachGoToLens(lens) {
  const dest = COACH_LENSES[lens] || COACH_LENSES.scatter;
  if (dest.breakdown && state.breakdownBy !== dest.breakdown) {
    state.breakdownBy = dest.breakdown;
    try { localStorage.setItem('flowDash.breakdownBy', dest.breakdown); } catch (e) { /* localStorage unavailable */ }
    resetMCGroup();
    if (state.breakdownHidden) /** @type {Set<string>} */ (state.breakdownHidden).clear();
    /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#breakdownToggle button')).forEach(b => {
      const on = b.dataset.bd === dest.breakdown;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    updateBreakdownLegend();
  }
  switchTab(dest.tab);   // re-renders + mounts the now-active tab's charts (the scroll target)
  const el = document.getElementById(dest.target);
  if (el) el.scrollIntoView({ block: 'center' });   // instant (reduced-motion safe); land on the chart
}

// Restore keyboard focus after a re-render. renderCoachPane() reassigns innerHTML, so the
// element the reader activated no longer exists; without this the focus ring vanishes and the
// next Tab restarts from the top of the document. Callers own their own escaping.
/** @param {string} selector */
function coachRefocus(selector) {
  /** @type {HTMLElement|null} */ (document.querySelector(`#coachPane ${selector}`))?.focus();
}

// Where keyboard focus lands on a guide, in whichever shape is rendered. The reading pane
// only exists in the wide library; in the narrow accordion the guide's own disclosure summary
// is the equivalent landing place. Never assume one shape: #coachReadingPane is null below
// 860px, and an unguarded ?.focus() there silently leaves focus on <body>.
/** @param {HTMLElement} guide */
function coachFocusGuideTarget(guide) {
  const target = /** @type {HTMLElement|null} */ (document.getElementById('coachReadingPane')
    || guide.closest('details.coach-guide-row')?.querySelector('summary'));
  target?.focus();
}

// Public navigation seam for dashboard help controls and page-scope interaction tests.
/** @param {string} guideId @returns {boolean} */
// eslint-disable-next-line no-unused-vars
function openCoachGuide(guideId) {
  // The unknown-id guard stays FIRST: a rejected id must leave view and selection untouched.
  if (!COACH_GUIDE_IDS.has(guideId)) return false;
  const priorView = state.coachView;
  const priorSel = state.coachGuideSel;
  state.coachView = 'guides';
  state.coachGuideSel = guideId;
  // Only the active tab is persisted. A deep link sets the view and selection for THIS
  // session but must not rewrite the reader's saved Coach landing preference: one click on a
  // chart's help pill would otherwise make Guides their permanent default. The switch and the
  // index buttons persist, because those are the reader choosing.
  switchTab('coach');
  // Resolve by dataset, never by a selector built from guideId.
  const guide = Array.from(/** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.coach-guide')))
    .find(el => el.dataset.coachGuideId === guideId);
  if (!guide) {
    // A known id that never rendered is still a failed navigation, so put the view and the
    // selection back rather than reporting false over a half-applied state change.
    state.coachView = priorView;
    state.coachGuideSel = priorSel;
    return false;
  }
  // In the narrow accordion the guide sits inside its own row inside its group; open both,
  // which is the design's "opens the row rather than selecting it". Both are null when wide.
  guide.closest('details.coach-guide-row')?.setAttribute('open', '');
  guide.closest('details.coach-group')?.setAttribute('open', '');
  guide.scrollIntoView({ block: 'center' });
  coachFocusGuideTarget(guide);
  return true;
}

// ── Per-row sparklines (inline SVG, REAL data only) ─────────────────────────
// "Read the shape before the words." Each generator draws its primary series in var(--sev), so the
// visual takes the row's severity colour and inherits the light-mode / colour-blind
// palette swap for free (never a literal hex). Sized for the 56px viz cell. Every
// series is REAL — pulled off the fired signal (or, for the lead-time shape, the
// live distribution); coachVizFor returns '' when a card has no honest series, so a
// sparkline is never fabricated (the "never fake a number" rule, applied to viz).
const COACH_VW = 52, COACH_VH = 30, COACH_VPAD = 2;
// Cap the glyph to the most recent ~quarter of weeks. NOT the failure threshold:
// coachVizBars splits 52px as (52 - 3*(n-1))/n, which only goes non-positive at n>=19;
// 12 is a conservative display window (the "week to week" span the card is about).
const COACH_BARS_MAX = 12;
/** @param {SafeHtml|SafeHtml[]} inner */
function coachSvg(inner) {
  return html`<svg viewBox="0 0 ${COACH_VW} ${COACH_VH}" width="${COACH_VW}" height="${COACH_VH}" aria-hidden="true">${inner}</svg>`;
}
/** @param {readonly number[]} values */
function coachFit(values) {
  const min = Math.min(...values), max = Math.max(...values), range = (max - min) || 1, n = values.length;
  return {
    x: (/** @type {number} */ i) => (n <= 1) ? COACH_VW / 2 : (i / (n - 1)) * (COACH_VW - COACH_VPAD * 2) + COACH_VPAD,
    y: (/** @type {number} */ v) => COACH_VH - COACH_VPAD - ((v - min) / range) * (COACH_VH - COACH_VPAD * 2),
  };
}
/** @param {number[]} values @returns {SafeHtml} */
function coachVizBars(values) {
  const n = values.length, gap = 3, bw = (COACH_VW - gap * (n - 1)) / n, max = Math.max(...values, 1);
  return coachSvg(values.map((v, i) => {
    const bh = Math.max(2, (v / max) * (COACH_VH - 4)), x = i * (bw + gap), y = COACH_VH - bh;
    return html`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.4" fill="var(--sev)" opacity="${(0.45 + 0.55 * (v / max)).toFixed(2)}"/>`;
  }));
}
/** @param {number[]} values @param {{target?: number, area?: boolean}} [opts] @returns {SafeHtml} */
function coachVizLine(values, opts = {}) {
  // x spans the DATA series across the full width; the target scalar joins only the y-pool
  // (so the target line stays in view) — appending it to the x-pool too would push the last
  // data point short of the right edge, leaving a gap (sleBreachRisk's target case).
  const f = { x: coachFit(values).x, y: coachFit(opts.target != null ? values.concat(opts.target) : values).y };
  const pts = values.map((v, i) => `${f.x(i).toFixed(1)},${f.y(v).toFixed(1)}`).join(' ');
  const ty = opts.target != null ? f.y(opts.target).toFixed(1) : null;
  return coachSvg(html`${opts.area ? html`<polygon points="${f.x(0).toFixed(1)},${COACH_VH - COACH_VPAD} ${pts} ${f.x(values.length - 1).toFixed(1)},${COACH_VH - COACH_VPAD}" fill="var(--sev)" opacity="0.13"/>` : ''}${ty !== null ? html`<line x1="0" y1="${ty}" x2="${COACH_VW}" y2="${ty}" stroke="var(--standard-text-dim)" stroke-width="1" stroke-dasharray="2 2" opacity="0.7"/>` : ''}<polyline points="${pts}" fill="none" stroke="var(--sev)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`);
}
/** @param {number[]} a @param {number[]} b @returns {SafeHtml} */
function coachVizDual(a, b) {
  // x spans each series across the full width from the LONGER series' length (not the
  // concatenated length, which would compress both lines into the left half); y shares one
  // origin from the combined range so the two series are vertically comparable.
  const f = { x: coachFit(a.length >= b.length ? a : b).x, y: coachFit(a.concat(b)).y };
  const pa = a.map((v, i) => `${f.x(i).toFixed(1)},${f.y(v).toFixed(1)}`).join(' ');
  const pb = b.map((v, i) => `${f.x(i).toFixed(1)},${f.y(v).toFixed(1)}`).join(' ');
  return coachSvg(html`<polyline points="${pb}" fill="none" stroke="var(--standard-text-dim)" stroke-width="1.5" stroke-linecap="round"/><polyline points="${pa}" fill="none" stroke="var(--sev)" stroke-width="1.7" stroke-dasharray="3.5 2" stroke-linecap="round"/>`);
}
/** @param {number[]} bins @returns {SafeHtml} */
function coachVizDist(bins) {
  const n = bins.length, gap = 1.6, bw = (COACH_VW - gap * (n - 1)) / n, max = Math.max(...bins, 1);
  return coachSvg(bins.map((v, i) => {
    const bh = Math.max(1.5, (v / max) * (COACH_VH - 3)), x = i * (bw + gap), y = COACH_VH - bh;
    return html`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1" fill="var(--sev)" opacity="${(0.4 + 0.55 * (v / max)).toFixed(2)}"/>`;
  }));
}
/** @param {number} pct @returns {SafeHtml} */
function coachVizDonut(pct) {
  const p = Math.max(0, Math.min(100, pct));
  const size = COACH_VH, r = (size - 7) / 2, cx = size / 2, c = 2 * Math.PI * r, dash = (c * p) / 100;
  return html`${[
    html`<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" aria-hidden="true">`,
    html`<circle cx="${cx}" cy="${cx}" r="${r.toFixed(1)}" fill="none" stroke="var(--standard-border)" stroke-width="4"/>`,
    html`<circle cx="${cx}" cy="${cx}" r="${r.toFixed(1)}" fill="none" stroke="var(--sev)" stroke-width="4" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${(c - dash).toFixed(1)}" transform="rotate(-90 ${cx} ${cx})"/>`,
    html`</svg>`,
  ]}`;
}
// Real lead-time distribution, binned for the multiModalLTD 'dist' sparkline (same
// source the detector reads, so the shape matches the lead-time chart).
/** @param {number} [nBins] @returns {number[]|null} */
function coachLeadTimeBins(nBins = 10) {
  const vals = getLeadTimeSeries(state.filtered).series.map(x => x.value).filter(v => v != null && v >= 0);
  if (vals.length < 2) return null;
  const min = Math.min(...vals), max = Math.max(...vals), range = (max - min) || 1;
  const bins = new Array(nBins).fill(0);
  vals.forEach(v => { let i = Math.floor(((v - min) / range) * nBins); if (i >= nBins) i = nBins - 1; if (i < 0) i = 0; bins[i]++; });
  return bins;
}
// Pick the right REAL-data sparkline for a fired card. Returns '' (no viz cell)
// when the signal carries no honest series — never an invented one.
/** @param {CoachEntry} entry @returns {string|SafeHtml} */
function coachVizFor(entry) {
  const signal = entry.signal || {};
  try {
    switch (entry.cardId) {
      case 'throughputInstability': {
        // Cap to the most recent ~quarter: coachVizBars splits a FIXED 52px across its
        // bars, so an uncapped long history (40+ weeks) drives the per-bar width negative
        // and the glyph silently vanishes (the empty-cell bug). The recent window is also
        // the slice the "week to week" framing is about; siblings cap their bars likewise.
        const s = /** @type {CoachSignals['throughputInstability']} */ (signal);
        return (Array.isArray(s.weeks) && s.weeks.length >= 2) ? coachVizBars(s.weeks.slice(-COACH_BARS_MAX)) : '';
      }
      case 'demandOverCapability': {
        const s = /** @type {CoachSignals['demandOverCapability']} */ (signal);
        return (Array.isArray(s.spark) && s.spark.length >= 2)
          ? coachVizDual(s.spark.map(p => p.a), s.spark.map(p => p.t)) : '';
      }
      case 'postCommitAbandon': {
        const s = /** @type {CoachSignals['postCommitAbandon']} */ (signal);
        // Composition is present whenever there are >=4 abandoned items, even
        // when primary is 'trend' (share below the concentration threshold) -- drawing
        // it unconditionally donut'd a figure the detail line never names. Gate on primary,
        // mirroring the detail-line renderer's own guard (coachSignalDetail's postCommitAbandon case).
        const pct = (s.primary === 'composition' && s.composition && s.composition.share != null) ? s.composition.share : s.rate;
        return (pct != null) ? coachVizDonut(pct) : '';
      }
      case 'sleBreachRisk': {
        const s = /** @type {CoachSignals['sleBreachRisk']} */ (signal);
        const series = /** @type {{stat: number|null}[]} */ ((s.trend && s.trend.sparkBuckets) || []).map(b => b.stat).filter(v => v != null);
        return (series.length >= 2) ? coachVizLine(series, { target: s.targetPct }) : '';
      }
      case 'agingBeyondSle':
        return agingBeyondSleViz(/** @type {AgingBeyondSlePresentation} */ (signal));
      case 'agingBlockerCluster': {
        const s = /** @type {CoachSignals['agingBlockerCluster']} */ (signal);
        // Real bars: the top clusters' rank values (days-blocked when live, else item count),
        // largest-first — the same ranking the detail line names.
        const vals = (Array.isArray(s.clusters) ? s.clusters : [])
          .map(c => (c.days != null ? c.days : c.count)).slice(0, BLOCKER_CLUSTER.sparkTop);
        return (vals.length >= 2) ? coachVizBars(vals) : '';
      }
      case 'blockerClusteringCost': {
        const s = /** @type {CoachSignals['blockerClusteringCost']} */ (signal);
        // Real bars: total blocked days per cause, costliest first, the same ranking the
        // detail line and the Risk tab card show.
        const vals = (Array.isArray(s.clusters) ? s.clusters : []).map(c => c.totalDays).slice(0, BLOCKER_CLUSTER.sparkTop);
        return (vals.length >= 2) ? coachVizBars(vals) : '';
      }
      case 'lowFlowEfficiency': {
        // Real donut: the active share (the FE % the detail line names), filled arc vs the wait.
        const s = /** @type {CoachSignals['lowFlowEfficiency']} */ (signal);
        return (s.pct != null) ? coachVizDonut(s.pct) : '';
      }
      case 'failureDemandSpike': {
        const s = /** @type {CoachSignals['failureDemandSpike']} */ (signal);
        const series = /** @type {{stat: number|null}[]} */ ((s.trend && s.trend.sparkBuckets) || []).map(b => b.stat).filter(v => v != null);
        return (series.length >= 2) ? coachVizLine(series, { area: true }) : '';
      }
      case 'wipCreep': {
        const s = /** @type {CoachSignals['wipCreep']} */ (signal);
        return (s.startWip != null && s.endWip != null) ? coachVizLine([s.startWip, s.endWip], { area: true }) : '';
      }
      case 'multiModalLTD': {
        const bins = coachLeadTimeBins();
        return bins ? coachVizDist(bins) : '';
      }
      default: return '';
    }
  } catch (e) { return ''; }   // a sparkline must never break the pane
}

// Bold the live figures in a finding line. The numbers are found in the PLAIN text, before
// any HTML entity exists, so an entity like &#39; can never be bolded; every part, the
// numbers included, is escaped by html. User data (e.g. composition.key) is still fully
// escaped; a digit inside it is only cosmetically bolded, never un-escaped. The control
// characters U+0001 and U+0002 are stripped from the line.
/** @param {unknown} plain @returns {SafeHtml} */
function coachFindingHtml(plain) {
  // Built via fromCharCode so NO raw control char lives in source (the
  // byte-concat build + editors would mangle a literal U+0001/U+0002).
  const strip = new RegExp('[' + String.fromCharCode(1) + String.fromCharCode(2) + ']', 'g');
  return html`${String(plain).replace(strip, '').split(/(\d[\d.,]*\d|\d)/).map((part, i) => i % 2 ? html`<b>${part}</b>` : part)}`;
}

// ── Renderers ───────────────────────────────────────────────────────────────
// The badge runs every refresh() (before the tab switch) so the count is live on
// every tab. It computes the signals ONCE and stashes them for renderCoachPane.
function renderCoachBadge() {
  const signals = runCoachDetectors();
  state._coachSignals = signals;
  paintCoachBadge(signals.length);
}

// The Coach tab's findings count; zero hides it.
/** @param {number} count */
function paintCoachBadge(count) {
  const badge = document.getElementById('coachCountBadge');
  if (!badge) return;
  badge.textContent = count > 0 ? String(count) : '';
  badge.hidden = count === 0;
}

// The Coach pane: a scannable briefing list. Each fired signal is one row whose
// header (title + live finding + real sparkline + severity) is always visible; the
// "why it matters / what to do / source" expands in place as a SINGLE-OPEN accordion
// (opening one closes the rest, so the overview stays scannable). Below the fired
// rows, a quiet "Planned next" section previews the detectors not yet built. Reads
// the signals stashed by renderCoachBadge (same refresh). No silent blank: an empty
// pane explains itself.
//
// Single-open state lives on state._coachOpen (session-only; renderCoachPane rebuilds
// innerHTML on every refresh, so a DOM-only .open class would be wiped). It defaults
// to the first / most-urgent card; an explicit null means the user collapsed all; a
// stale id (card no longer firing) falls back to the first.
// The percentile ladder: the Coach tab's teaching view of the same five
// markers the Lead/Cycle distribution strips draw. Value, plain-language meaning,
// percentile. Coach tab ONLY: on the live chart, clustered percentiles break the
// aligned label layout, which is why 3a keeps it here.
//
// It reads state._kpiDistLadders, which renderKPIs() fills earlier in the SAME
// refresh() from the one sort behind the strips. There is no percentile maths in
// this file by design: a second computation is exactly how a teaching block and
// the chart it explains start disagreeing.
/** @type {{id: keyof PercentileLadder, pct: string, meaning: string}[]} */
const LADDER_RUNGS = [
  { id: 'p50', pct: '50th', meaning: `half of delivered items finished by here` },
  { id: 'p70', pct: '70th', meaning: `7 in 10 finished by here` },
  { id: 'p85', pct: '85th', meaning: `the safer planning bound: most delivered work finished by here` },
  { id: 'p95', pct: '95th', meaning: `19 in 20 finished by here` },
  { id: 'p98', pct: '98th', meaning: `almost everything; the realistic worst case` },
];

/** @param {'lead'|'cycle'} which @returns {SafeHtml} */
function percentileLadderHtml(which) {
  const stash = /** @type {KpiDistLadders|undefined} */ (state._kpiDistLadders);
  const stashed = stash && stash.ref === state.filtered ? stash[which] : null;
  const label = which === 'cycle' ? `Cycle Time` : `Lead Time`;
  const empty = (/** @type {string|SafeHtml} */ body) => html`<section class="coach-guide-section"><h4>The percentile ladder</h4><p class="coach-ladder-empty">${body}</p></section>`;
  // Three distinct absences, because they have three distinct causes and pointing the
  // reader at the wrong one wastes their time. Lead is UNGATED, so a missing lead
  // distribution can only mean an empty delivered cohort, which really is the filter or
  // the date window. Cycle can additionally fail its availability gate on an export with
  // no status history, where no filter change can ever help — cycleUnavailableReason()
  // owns that reason and the Cycle Time card states it, so defer rather than restate it.
  // A degenerate cohort is neither: the card renders normally and says nothing at all,
  // so the ladder has to name that case itself. Its sharpest form, a Cycle cohort where
  // every item is exactly zero, means the dates and recorded To Do time leave no time
  // between To Do and Done, so it gets its own branch gated on the explicit all-zero flag:
  // a zero 95th or 98th still allows a non-zero maximum, so no percentile can gate it.
  if (state.githubRepository && which === 'cycle') return empty(GITHUB_REPOSITORY_NO_STAGES);
  if (!stashed) {
    return empty(which === 'cycle'
      ? `Cycle Time percentiles are unavailable in this view, so there is no ladder to show. ` +
        `The Cycle Time card states the reason, which may be the loaded data itself rather ` +
        `than anything you can change here.`
      : `No delivered items fall in the current filters and date window, so there are no ` +
        `Lead Time percentiles to lay out as a ladder. Widen the date range or clear a ` +
        `filter and the ladder returns with them.`);
  }
  if (which === 'cycle' && /** @type {KpiDistLadders} */ (stash).cycleAllZero) {
    return empty(html`${[
      html`The dates and recorded To Do time leave no time between leaving To Do and reaching Done for any completed `,
      html`item with a measurable Cycle Time in this view, so there is no Cycle Time spread to lay out `,
      html`as a ladder. This usually means a status your team works in is categorised as To Do or `,
      html`Done, which Edit workflow stages can recategorise as In Progress, or that the loaded data lacks `,
      html`each item's status transitions.`,
    ]}`);
  }
  const unit = which === 'cycle' ? /** @type {KpiDistLadders} */ (stash).cycleUnit : /** @type {KpiDistLadders} */ (stash).leadUnit;
  // The gate is p95 === 0, which mirrors the strip's own empty test. State exactly what
  // that implies and no more: values are non-negative and sorted, so a zero 95th makes
  // every percentile BELOW it zero too — but not the 98th, which can still be days out.
  // Claiming all five are 0 and naming a cause ("finished on the day
  // it started") would be wrong for Lead Time, whose clock starts at creation.
  if (!stashed.p95) {
    return empty(`${label} is 0 ${unit} at every percentile up to the 95th in this ` +
      `view, so there is no spread to lay out as a ladder. The distribution strip reports ` +
      `the same.`);
  }
  const dist = stashed;
  const rows = LADDER_RUNGS
    .map(rung => html`${[
      html`<tr>`,
      html`<td class="coach-ladder-value">${fmtDuration(dist[rung.id], unit)}<span class="coach-ladder-unit">${unit[0]}</span></td>`,
      html`<td class="coach-ladder-meaning">${rung.meaning}</td>`,
      html`<td class="coach-ladder-pct" data-pct="${rung.id}">${rung.pct}</td>`,
      html`</tr>`,
    ]}`);
  return html`${[
    html`<section class="coach-guide-section">`,
    html`<h4>The percentile ladder</h4>`,
    html`<p>The ${label} percentiles, read as a ladder.</p>`,
    html`<table class="coach-ladder"><tbody>${rows}</tbody></table>`,
    html`</section>`,
  ]}`;
}

// Guides library breakpoint contract: keep aligned with the matching media query in
// src/style/16-flow-coach.css.
const coachNarrowGuidesMedia = window.matchMedia('(max-width: 860px)');
coachNarrowGuidesMedia.addEventListener('change', () => {
  if (document.getElementById('coachPane')) renderCoachPane();
});

function renderCoachPane() {
  const pane = document.getElementById('coachPane');
  if (!pane) return;
  const signals = /** @type {CoachEntry[]} */ (state._coachSignals || runCoachDetectors());

  let openId;
  if (state._coachOpen === null) openId = null;
  else if (state._coachOpen && signals.some(e => e.cardId === state._coachOpen)) openId = state._coachOpen;
  else openId = signals.length ? signals[0].cardId : null;
  state._coachOpen = openId;   // persist the resolved value so the toggle below is consistent

  const firedHtml = signals.map(entry => {
    const card = getCoachCard(entry.cardId);
    if (!card) return '';   // guard: an unknown cardId skips the card rather than throwing
    const detail = coachFindingHtml(entry.cardId === 'agingBeyondSle'
      ? agingBeyondSleDetail(entry.signal, true)
      : coachSignalDetail(entry.cardId, entry.signal));
    const sevClass = entry.severity === 'alert' ? 'coach-alert' : 'coach-warn';
    const sevWord = entry.severity === 'alert' ? 'Act' : 'Watch';
    const sevIcon = entry.severity === 'alert' ? icon('exclamation', 'sm') : icon('warning', 'sm');
    const isOpen = entry.cardId === openId;
    const viz = coachVizFor(entry);   // REAL sparkline, or '' (no cell) — never invented
    const mv = coachMoveFor(entry);
    const parked = entry.cardId === 'agingBeyondSle' ? agingParkedSentence(entry.signal.parkedCount) : '';
    return html`${[
      html`<article class="coach-card ${sevClass}${isOpen ? ' is-open' : ''}">`,
      html`<button type="button" class="coach-row-header" aria-expanded="${isOpen ? 'true' : 'false'}" data-coach-card="${entry.cardId}">`,
      html`<span class="coach-viz" aria-hidden="true">${viz}</span>`,
      html`<span class="coach-main">`,
      html`<span class="coach-title">${card.title}</span>`,
      html`<span class="coach-detail">${detail}</span>`,
      html`</span>`,
      html`<span class="coach-side">`,
      html`<span class="coach-sev-tag">${sevIcon}${sevWord}</span>`,
      html`<span class="coach-chevron" aria-hidden="true"></span>`,
      html`</span>`,
      html`</button>`,
      html`<div class="coach-lead">`,
      html`<button type="button" class="btn btn-ghost coach-act" data-coach-lens="${mv.lens}">${mv.label}</button>`,
      limitationChipHtml('coach:' + entry.cardId, COACH_CARD_MEASURES[entry.cardId] || []),
      html`</div>`,
      html`<div class="coach-body"><div class="coach-body-inner"><div class="coach-body-pad">`,
      html`<div><span class="coach-block-label">What to do</span><p class="coach-move">${card.move}</p></div>`,
      html`<div><span class="coach-block-label">Why it matters</span><p class="coach-means">${card.whatItMeans}${parked ? ` ${parked}` : ''}</p></div>`,
      html`<p class="coach-cite">${card.citation}</p>`,
      html`</div></div></div>`,
      html`</article>`,
    ]}`;
  });

  const emptyHtml = signals.length ? '' : state.githubRepository
    ? html`<div class="coach-empty"><strong>No applicable findings in this selection.</strong> Lead Time, delivery and filed intake can still be assessed when enough history is available.</div>`
    : html`<div class="coach-empty"><strong>Nothing to flag right now.</strong><br>The coach watches for aging work, work-in-progress creep, unstable delivery, lead-time distribution problems, demand outstripping delivery, rising rework, and abandonment, and surfaces them here as soon as your data shows them. On a small or very new board there may simply not be enough history yet.</div>`;

  // Planned rows: title + what each WILL watch for. No figure, no severity — a not-yet-firing
  // detector must never show a number or an Act/Watch badge. The whole "Planned next" section
  // is OMITTED when nothing is planned (all detectors shipped), so an empty header never shows.
  const plannedHtml = COACH_PLANNED.length
    ? html`<div class="coach-planned-group"><div class="coach-planned-head">Planned next</div>${COACH_PLANNED.map(p => html`${[
      html`<div class="coach-planned">`,
      html`<span class="coach-planned-main">`,
      html`<span class="coach-planned-title">${p.title}</span>`,
      html`<span class="coach-planned-watch">${p.watches}</span>`,
      html`</span>`,
      html`<span class="coach-planned-tag">Planned</span>`,
      html`</div>`,
    ]}`)}</div>`
    : '';

  // ── Guides library ────────────────────────────────────────────────────────
  // Every guide article renders on every pass, with all but the selected one `hidden`.
  // That is forced, not stylistic: coach-percentile-ladder and tooltip-hierarchy assert a
  // .coach-guide is attached the moment the Coach tab opens, with the default Findings view
  // active, and coach-panel asserts the Findings cards still count after openCoachGuide has
  // switched to Guides. Rendering only the active view reds all of them.
  // Normalise BOTH persisted keys here, symmetrically. They are validated on read, but this
  // render is also reached after in-session assignment, and an unrecognised coachView fails
  // worse than an unrecognised guide: it hides both views and leaves the pane blank.
  if (state.coachView !== 'findings' && state.coachView !== 'guides') state.coachView = 'findings';
  if (!COACH_GUIDE_IDS.has(/** @type {string} */ (state.coachGuideSel))) state.coachGuideSel = 'lead-time';
  const selectedGuide = /** @type {CoachGuide} */ (COACH_GUIDE_BY_ID.get(/** @type {string} */ (state.coachGuideSel)));

  // The index is in GROUP order; the reading pane stays in COACH_GUIDES SOURCE order,
  // which is what tests/coach-panel.spec.ts pins as expectedGuideIds. Different DOM,
  // different order, on purpose.
  const indexGroups = [
    ...COACH_GUIDE_GROUPS.map(group => ({ key: group.key, guides: coachGroupGuides(group.key) })),
    { key: COACH_UNGROUPED.key, guides: coachGroupGuides(COACH_UNGROUPED.key) },
  ].filter(group => group.guides.length);

  const indexHtml = () => html`${[
    html`<div class="coach-index">`,
    html`<div class="coach-index-filter">`,
    html`<input type="search" id="coachGuideFilter" placeholder="Filter guides" aria-label="Filter guides">`,
    html`</div>`,
    html`<p class="coach-index-empty" role="status"></p>`,
    indexGroups.map(group => html`${[
      html`<div class="coach-index-group" data-coach-group="${group.key}">`,
      html`<div class="coach-index-head">${coachGroupLabel(group.key)}</div>`,
      group.guides.map(guide => html`${[
        html`<button type="button" class="coach-guide-nav${guide.id === selectedGuide.id ? ' is-selected' : ''}"`,
        html` data-coach-guide-id="${guide.id}"`,
        html` aria-current="${guide.id === selectedGuide.id ? 'true' : 'false'}">`,
        html`${guide.title}`,
        html`</button>`,
      ]}`),
      html`</div>`,
    ]}`),
    html`</div>`,
  ]}`;

  const readingHtml = () =>
    html`<div class="coach-reading" id="coachReadingPane" tabindex="0">${COACH_GUIDES.map(guide => coachGuideArticleHtml(guide, guide.id !== selectedGuide.id))}</div>`;

  // Below 860px a 292px index beside a readable measure no longer fits, so the same guides
  // render as the grouped accordion instead. It is EITHER shape and never both: a second
  // subtree would emit the nineteen articles twice and break the .coach-guide count contract
  // every Coach spec rests on. The <details> sits on the GROUP, never on a guide, so no
  // .coach-guide ever carries `open`. Setup and scope starts collapsed — it explains what the
  // dashboard counts, so it is the group a reader scrolling for a metric wants out of the way.
  // Built lazily: the wide branch is the only consumer, and eagerly building nineteen articles
  // plus two percentile ladders only to discard them below 860px is pure waste.
  const guidesHtml = coachNarrowGuidesMedia.matches
    ? html`<div class="coach-accordion">${indexGroups.map(group => html`${[
      html`<details class="coach-group" data-coach-group="${group.key}"${group.key === 'setup' ? '' : ' open'}>`,
      html`<summary class="coach-group-head">`,
      html`<span class="coach-group-label">${coachGroupLabel(group.key)}</span>`,
      html`<span class="coach-group-sub">${coachGroupSub(group.key)}</span>`,
      html`<span class="coach-chevron" aria-hidden="true"></span>`,
      html`</summary>`,
      // Each GUIDE is its own disclosure row, collapsed by default. Without this the
      // narrow shape is one continuous wall of every guide body at once, and the design's
      // "opens the row rather than selecting it" has no row to open.
      group.guides.map(guide => html`${[
        html`<details class="coach-guide-row" data-coach-guide-row-id="${guide.id}">`,
        html`<summary class="coach-guide-row-head">`,
        html`<span class="coach-guide-row-main">`,
        html`<span class="coach-guide-row-title">${guide.title}</span>`,
        html`<span class="coach-guide-row-sum">${guide.summary}</span>`,
        html`</span>`,
        html`<span class="coach-chevron" aria-hidden="true"></span>`,
        html`</summary>`,
        coachGuideArticleHtml(guide, false),
        html`</details>`,
      ]}`),
      html`</details>`,
    ]}`)}</div>`
    : html`<div class="coach-library">${indexHtml()}${readingHtml()}</div>`;

  // The switch is deliberately a quieter relative of .tab-strip, one level down the
  // hierarchy. Each count is read live: the Findings count must match #coachCountBadge,
  // the Guides count is COACH_GUIDES.length, never a literal.
  const switchHtml =
    html`<div class="coach-view-switch" role="group" aria-label="Coach view">${[['findings', 'Findings', signals.length], ['guides', 'Guides', COACH_GUIDES.length]].map(([view, label, count]) => html`${[
      html`<button type="button" class="coach-view-btn${state.coachView === view ? ' is-active' : ''}"`,
      html` data-coach-view="${view}" aria-pressed="${state.coachView === view ? 'true' : 'false'}">`,
      html`${label} <span class="coach-view-count">${count}</span>`,
      html`</button>`,
    ]}`)}</div>`;

  // Selecting a guide re-renders the pane, which would reset the index column's scroll to
  // the top and throw away the row the reader just clicked. Carry it across.
  const priorIndexScroll = pane.querySelector('.coach-index')?.scrollTop ?? 0;

  setHtml(pane, html`${[
    switchHtml,
    state.githubRepository ? html`<p class="card-empty">${GITHUB_REPOSITORY_NO_STAGES}</p>` : '',
    html`<div class="coach-view" data-coach-view-body="findings"${state.coachView === 'findings' ? '' : ' hidden'}>`,
    coachSampleHtml(),
    signals.length ? html`<div class="coach-cards">${firedHtml}</div>` : emptyHtml,
    plannedHtml,
    html`</div>`,
    html`<div class="coach-view" data-coach-view-body="guides"${state.coachView === 'guides' ? '' : ' hidden'}>`,
    guidesHtml,
    html`</div>`,
  ]}`);

  const indexEl = pane.querySelector('.coach-index');
  if (indexEl) indexEl.scrollTop = priorIndexScroll;

  // CSP is script-src 'self' — no inline onclick; wire after setting innerHTML.
  // Header toggles single-open; the move button (inside the body) navigates to the lens.
  /** @type {NodeListOf<HTMLElement>} */ (pane.querySelectorAll('.coach-row-header')).forEach(btn => {
    btn.addEventListener('click', () => {
      const id = /** @type {string} */ (btn.dataset.coachCard);
      state._coachOpen = (state._coachOpen === id) ? null : id;
      renderCoachPane();
      // CSS.escape: the id reaches querySelector as an attribute value, as in the guide handler below.
      coachRefocus(`.coach-row-header[data-coach-card="${CSS.escape(id)}"]`);
    });
  });
  /** @type {NodeListOf<HTMLElement>} */ (pane.querySelectorAll('.coach-act')).forEach(btn => {
    btn.addEventListener('click', () => coachGoToLens(/** @type {string} */ (btn.dataset.coachLens)));
  });
  /** @type {NodeListOf<HTMLElement>} */ (pane.querySelectorAll('.coach-view-btn')).forEach(btn => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.coachView;
      if (view !== 'findings' && view !== 'guides') return;
      state.coachView = view;
      try { localStorage.setItem('flowDash.coachView', view); } catch (e) { /* localStorage unavailable */ }
      renderCoachPane();
      // The re-render replaced the button that was just activated, which would drop keyboard
      // focus to <body>. Put it back on the replacement so the tab position survives.
      coachRefocus(`.coach-view-btn[data-coach-view="${view}"]`);
    });
  });
  /** @type {NodeListOf<HTMLElement>} */ (pane.querySelectorAll('.coach-guide-nav')).forEach(btn => {
    btn.addEventListener('click', () => {
      const id = /** @type {string} */ (btn.dataset.coachGuideId);
      if (!COACH_GUIDE_IDS.has(id)) return;   // own-key gate, never obj[id]
      state.coachGuideSel = id;
      try { localStorage.setItem('flowDash.coachGuideSel', id); } catch (e) { /* localStorage unavailable */ }
      renderCoachPane();
      // CSS.escape: membership in COACH_GUIDE_IDS is not the same property as being safe to
      // interpolate into a selector, and this value reaches querySelector as a fragment.
      coachRefocus(`.coach-guide-nav[data-coach-guide-id="${CSS.escape(id)}"]`);
    });
  });

  // Typing filters the index in place — the pane is NOT re-rendered, so the query never has
  // to be echoed back into markup. A re-render for another reason (selecting a guide, a data
  // refresh) rebuilds the input empty and the index unfiltered, so restore both: the value as
  // a DOM property, never as an attribute in the emitted string.
  const filterEl = /** @type {HTMLInputElement|null} */ (pane.querySelector('#coachGuideFilter'));
  if (filterEl) {
    filterEl.value = coachGuideIndex.filterQuery;
    filterEl.addEventListener('input', () => {
      coachGuideIndex.filterQuery = filterEl.value;
      applyCoachGuideFilter(pane);
    });
    applyCoachGuideFilter(pane);
  }
}
