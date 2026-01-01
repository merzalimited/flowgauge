// Compile-only calls use the production globals, with no runtime stand-ins.
const transitionWithAuthor = { at: new Date('2025-01-10T00:00:00Z'), from: 'To Do', to: 'In Progress', author: 'fixture' };
const flowTransitions: readonly FlowTransition[] = [
  transitionWithAuthor,
  { at: '2025-01-20T00:00:00Z', from: 'In Progress', to: 'Done' },
  { at: 1737331200000, from: null, to: null },
  { at: null },
  { at: undefined },
];
const flowCategoryOf: FlowCategoryOf = status => status === 'To Do' ? 'todo' : status === null ? null : 'active';
const dateMs: number|null = _toMs(new Date('2025-01-01T00:00:00Z'));
const stringMs: number|null = _toMs('2025-01-01T00:00:00Z');
const numberMs: number|null = _toMs(1735689600000);
const absentMs: number|null = _toMs(undefined);
const flowIntervals: FlowInterval[] = statusIntervalsFromTransitions(flowTransitions, dateMs, numberMs, null);
statusIntervalsFromTransitions(null, stringMs, absentMs);
const transitionFlow: TransitionFlow = computeFlowFromTransitions(flowTransitions, { created: dateMs, end: stringMs, now: new Date(), catOf: flowCategoryOf });
const nullableCycleDays: number|null = transitionFlow.cycleDays;
computeFlowFromTransitions(undefined);
computeFlowFromTransitions(null, null);

// @ts-expect-error An object is not a supported timestamp.
_toMs({ at: 1735689600000 });
// @ts-expect-error Transition timestamps use the same timestamp contract.
computeFlowFromTransitions([{ at: {} }]);
// @ts-expect-error Categories are the five declared workflow categories.
computeFlowFromTransitions(flowTransitions, { catOf: () => 'backlog' });
// @ts-expect-error An unfinished item has no Cycle Time.
const requiredCycleDays: number = transitionFlow.cycleDays;
