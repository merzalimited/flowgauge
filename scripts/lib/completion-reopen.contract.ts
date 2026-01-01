// Compile-only calls to the production script globals; no emitted runtime code.
const completionTransitions: readonly FlowTransition[] = [
  { at: new Date(0), from: 'To Do', to: 'In Progress' },
  { at: '2025-01-10T00:00:00Z', from: null, to: 'Done' },
  { at: 0 },
  { at: null, from: 'Done', to: null },
  { at: undefined, from: undefined, to: undefined },
];
const completionCategories: CompletionCategoryOf = status => status === 'Done' ? 'done' : 'active';
const completionNullCategory: CompletionCategoryOf = () => null;
const completionUndefinedCategory: CompletionCategoryOf = () => undefined;
const completionMetadataTransition = { at: 0, from: 'To Do', to: 'Done', author: 'Alex' };
const completionResult: number|null = firstDoneEntryMs(completionTransitions, new Date(0), completionCategories);
const completionReopenCount: number = countReopensFromDone(completionTransitions, completionCategories);
firstDoneEntryMs([completionMetadataTransition], '2025-01-01T00:00:00Z', completionNullCategory);
countReopensFromDone([completionMetadataTransition], completionUndefinedCategory);
firstDoneEntryMs(completionTransitions, 0, completionCategories);
firstDoneEntryMs(null, null, completionCategories);
firstDoneEntryMs(undefined, undefined, completionCategories);
countReopensFromDone(null, completionCategories);
countReopensFromDone(undefined, completionCategories);

// @ts-expect-error Transition timestamps accept Date, string, number or nullish values.
firstDoneEntryMs([{ at: {} }], 0, completionCategories);
// @ts-expect-error Reopen timestamps use the same timestamp contract.
countReopensFromDone([{ at: {} }], completionCategories);
// @ts-expect-error Created uses the timestamp contract.
firstDoneEntryMs(completionTransitions, {}, completionCategories);
// @ts-expect-error Status names are strings or nullish values.
countReopensFromDone([{ at: 0, to: 42 }], completionCategories);
// @ts-expect-error Category callbacks return declared categories or nullish values.
firstDoneEntryMs(completionTransitions, 0, () => 'unknown');
// @ts-expect-error Missing completion is nullable.
const completionRequiredResult: number = firstDoneEntryMs(completionTransitions, 0, completionCategories);
