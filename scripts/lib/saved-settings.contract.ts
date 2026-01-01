// Actual producers and consumers share the live/stored exchange.
const savedSettings = captureSnapshotSettings();
const preparedSettings = prepareSnapshotSettings(savedSettings);
const savedPriorView: DatasetView = applyDatasetView(preparedSettings.view);
restoreDatasetView(savedPriorView);
restoreSnapshotFilters(preparedSettings.settings);
const savedDatasetSettings = captureDatasetSettings();
restoreDatasetSettings(savedDatasetSettings);
persistPendingWorkflowSettings();
const savedWorkflowInput: unknown = JSON.parse('{"stages":[]}');
if (validateWorkflowDefinition(savedWorkflowInput, ['A'])) {
  const restoredWorkflow = recomputeStageBoundaries(cloneWorkflowDefinition(savedWorkflowInput));
  persistWorkflowDefinition(restoredWorkflow, 'compile-only');
  const loadedWorkflow = loadPersistedWorkflowDefinition('compile-only', restoredWorkflow, ['A']);
  applyRestoredWorkflow(loadedWorkflow, ['A'], savedWorkflowInput);
}
const savedBound: string|null = savedSettings.dateRange.from;
const restoredBound: Date|null|undefined = preparedSettings.view.dateRange?.from;
const savedFilter: unknown[] = savedSettings.filters.type;
const liveFilter: Set<unknown> = state.filters.type;
// @ts-expect-error Stored bounds are strings, never live Dates.
const invalidSavedBound: SavedSettings['dateRange'] = { from: new Date(), to: null };
// @ts-expect-error Live bounds are Dates, never stored strings.
const invalidLiveBound: DatasetView = { dateRange: { from: '2026-01-01', to: null } };
// @ts-expect-error Capture produces arrays, not live Sets.
const invalidSavedFilter: SavedSettings['filters'] = { type: new Set(['Task']) };
// @ts-expect-error Live filters remain Sets, not saved arrays.
state.filters.type = ['Task'];
// @ts-expect-error Known stage producers require names.
const invalidKnownStage: WorkflowStage = { id: 'A', category: 'active', statuses: ['A'] };
// @ts-expect-error Known definitions require numeric boundaries.
const invalidKnownDefinition: WorkflowDefinition = { stages: [], commitmentStageIndex: '0', doneStageIndex: 0 };
// Unvalidated stored values remain unknown, including old scalar and map shapes.
prepareSnapshotSettings({ excludeTasksSubtasks: 'legacy-truthy', leadTimeMode: 'system', filters: { type: {} } });
// @ts-expect-error A raw stored bound does not promise a live date.
const unvalidatedBound: ForecastDateWindow = preparedSettings.settings.dateRange;
// @ts-expect-error The actual application rejects stored strings in live date bounds.
applyDatasetView({ dateRange: { from: '2026-01-01', to: null } });
// @ts-expect-error The actual rollback rejects stored strings in live date bounds.
restoreDatasetView({ dateRange: { from: null, to: '2026-01-31' } });
// @ts-expect-error Dataset rollback cannot replace live dates with saved bounds.
restoreDatasetSettings({ ...savedDatasetSettings, dateRange: savedSettings.dateRange });
// @ts-expect-error Workflow persistence accepts the live shape only after validation.
persistWorkflowDefinition(savedWorkflowInput, 'compile-only');
// Reader keys come from the writer even though their stored values remain unknown.
const savedReaderPeriod: RawSavedSettings['throughputPeriod'] = savedSettings.throughputPeriod;
const savedViewBounds: ForecastState['dateRange']|undefined = preparedSettings.view.dateRange;
