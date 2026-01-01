// Compile-only calls connect the actual CSV and editor producers to their real consumers.
const csvWorkflow = defRenameStage(state.workflowDefinition, 'stage_A', 'Renamed');
commitWorkflowEdit(csvWorkflow);
state.workflowDefinition = csvWorkflow;
deriveStatusCategoriesFromStages(csvWorkflow);
buildStageIndexOf(csvWorkflow);
parseCSV(new File(['Key,Status\nA,Work'], 'issues.csv'));
const csvWorkflowDate: Date|null = parseJiraDate({ legacy: true });
const csvDetection = detectAndInferStatusCategories();
seedWorkflowDefinition(csvDetection.inferred, scopeAndLoadWorkflowStorage(), csvDetection.usedNameKeyedDetection, csvWorkflow);
// @ts-expect-error An editor result retains stages rather than erasing the result to any.
const csvWorkflowScalar: number = csvWorkflow.stages;
// @ts-expect-error Workflow stages are a collection.
commitWorkflowEdit({ stages: 42 });
// @ts-expect-error Status members are a collection even for legacy workflows.
defRenameStage({ stages: [{ name: 'A', category: 'active', statuses: 42 }] }, 'A', 'B');
seedWorkflowDefinition(csvDetection.inferred, scopeAndLoadWorkflowStorage(), csvDetection.usedNameKeyedDetection);
const csvDisplayName: unknown = resolveStatusDisplayName({ legacy: true });
const csvNumericLabel: boolean = isNumericStatusLabel(42);
defMoveStatusToStage(csvWorkflow, {}, 42);
defReorderStage(csvWorkflow, 42, -1, [42]);
defMoveStageToIndex(csvWorkflow, 42, 0, [42]);
defSetStageCategory(csvWorkflow, 42, {});
