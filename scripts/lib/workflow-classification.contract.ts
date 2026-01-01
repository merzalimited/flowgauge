// Compile-only calls use the shipped globals, including readonly and absent inputs.
const workflowText: WorkflowText = null;
const workflowKey: WorkflowKey = 42;
const workflowCategories: WorkflowCategories = { Backlog: 'todo', Work: 'active', Queue: 'custom', Missing: undefined };
const workflowRank: WorkflowRank = { Backlog: 0, Work: 1 };
const workflowDetected: readonly { id: WorkflowKey, name?: WorkflowText }[] = [{ id: workflowKey, name: null }, { id: 'Work' }];
const workflowRows: readonly { transitions?: readonly { at: Date|number, from?: WorkflowText, to?: WorkflowText }[]|null }[] = [
  { transitions: [{ at: new Date(0), from: 'Backlog', to: 'Work' }, { at: 1, from: null, to: undefined }] },
  { transitions: null }, {},
];
const workflowStage: WorkflowStage = { id: 'stage_Work', name: 'Work', category: undefined, statuses: [workflowKey, 'Work'] };
const workflowProjection: WorkflowProjection = { stages: [workflowStage] };
const workflowMapped: 'todo'|'active'|'done'|null = mapJiraStatusCategory(workflowText);
const workflowCancelled: boolean = isCancelledStatusName('cancelled');
const workflowInferred: WorkflowInference = inferCategoryForStatus(workflowText, undefined, workflowKey);
const workflowFallback: FlowCategory|undefined = categorizeStatusForFallback(workflowText, null);
const workflowRanks: Record<string, number> = inferStatusOrderFromTransitions(workflowRows);
const workflowPromoted: { categories: WorkflowCategories, promoted: string[] } = promoteCommittedTodos(workflowCategories, workflowRank);
const workflowDefinition: WorkflowDefinition = deriveDefaultWorkflowDefinition(workflowCategories, workflowDetected, workflowRank);
const workflowProjected: Record<string, string|undefined> = deriveStatusCategoriesFromStages(workflowProjection);
const workflowIndex: number|null = buildStageIndexOf(workflowProjection)(workflowKey);
mapJiraStatusCategory(undefined);
inferCategoryForStatus(null, null, null);
inferCategoryForStatus(undefined, undefined, undefined);
categorizeStatusForFallback(undefined, undefined);
inferStatusOrderFromTransitions(null);
inferStatusOrderFromTransitions(undefined);
promoteCommittedTodos(workflowCategories, null);
promoteCommittedTodos(workflowCategories, undefined);
deriveDefaultWorkflowDefinition(workflowCategories, null, null);
deriveDefaultWorkflowDefinition(workflowCategories, undefined);
for (const projection of [null, undefined, {}, { stages: null }]) {
  deriveStatusCategoriesFromStages(projection);
  buildStageIndexOf(projection)('unknown');
}

// @ts-expect-error Classification column text cannot be an object.
mapJiraStatusCategory({});
// @ts-expect-error Classification status text cannot be an object.
inferCategoryForStatus('', {}, null);
// @ts-expect-error The category-only wrapper keeps the classification text contract.
categorizeStatusForFallback({}, 'Work');
// @ts-expect-error Cancellation matching takes a string.
isCancelledStatusName(42);
// @ts-expect-error Transition ranks accept Date or number timestamps, not strings.
inferStatusOrderFromTransitions([{ transitions: [{ at: '2025-01-01' }] }]);
// @ts-expect-error WorkflowStage statuses must be a readonly collection of string or numeric keys.
deriveStatusCategoriesFromStages({ stages: [{ category: 'active', statuses: 'Work' }] });
// Legacy restored status members retain the runtime's native coercion.
buildStageIndexOf({ stages: [{ category: 'active', statuses: [{}] }] });
// @ts-expect-error Newly produced stages still require string or numeric status keys.
const workflowMalformedProducer: WorkflowStage = { id: 'bad', name: 'Bad', category: 'active', statuses: [{}] };
// @ts-expect-error Unknown stage indices are nullable.
const workflowRequiredIndex: number = buildStageIndexOf(workflowProjection)('unknown');
// @ts-expect-error Existing inherited reserved-ID lookups can produce an undefined category.
const workflowRequiredCategory: FlowCategory = inferCategoryForStatus('', '', 'constructor').category;
// @ts-expect-error The category-only wrapper honestly retains possible absence.
const workflowRequiredFallback: FlowCategory = categorizeStatusForFallback('', 'Work');
// @ts-expect-error Precise generated stages keep string categories.
const workflowNumericCategory: WorkflowStage = { id: 'A', name: 'A', category: 42, statuses: ['A'] };
const workflowLegacy: LiveWorkflow = { stages: [{ name: { label: 'Legacy' }, category: { phase: 42 }, statuses: [{}] }] };
const workflowLegacyCategories: Record<PropertyKey, unknown> = deriveStatusCategoriesFromStages(workflowLegacy);
const workflowLegacyDefinition: WorkflowDefinition<unknown, unknown> = deriveDefaultWorkflowDefinition({ A: { phase: 42 } }, [{ id: 'A', name: { label: 'Legacy' } }]);
const workflowLegacyPromotion: WorkflowCategories<unknown> = promoteCommittedTodos({ A: { phase: 42 } }, workflowRank).categories;
const workflowLegacyOwn: unknown = ownStatusCategory(workflowLegacyCategories, 'A');
const workflowLegacyEffective: unknown = effectiveStatusCategoryWithConfig({ status: 'A', statusCategory: '' }, { inputFormat: 'transitions', statusCategoriesById: workflowLegacyCategories });
// @ts-expect-error A legacy projection does not promise strings.
const workflowLegacyText: string = workflowLegacyCategories.A;
// @ts-expect-error A legacy lookup does not promise strings.
const workflowLegacyOwnText: string = ownStatusCategory(workflowLegacyCategories, 'A');
// @ts-expect-error A broad configuration does not promise a string category.
const workflowLegacyEffectiveText: string|null = effectiveStatusCategoryWithConfig({ status: 'A', statusCategory: '' }, { inputFormat: 'transitions', statusCategoriesById: workflowLegacyCategories });

const workflowNumericProjection: Record<PropertyKey, number|undefined> = deriveStatusCategoriesFromStages({ stages: [{ category: 42, statuses: ['A'] }] });
// @ts-expect-error Raw numeric categories are preserved rather than promised as strings.
const workflowNumericProjectionText: string = workflowNumericProjection.A;
