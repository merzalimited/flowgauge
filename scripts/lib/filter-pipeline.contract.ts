// Compile-only probes link the real filtering boundaries to checked consumers.
function checkFilterPipeline(raw: readonly RawIssueRow[], context: IssueImportContext) {
  const rows = mapImportedIssueRows(raw, context);
  state.rows = rows;
  const columns: FilterColumn[] = buildFilterColumns(rows);
  state.filterableCols = columns;
  initializeDatasetFilters();
  applyFilters();
  for (const row of rows) {
    const completed: boolean|'' = isCompleted(row);
    const wip: boolean = isWIP(row);
    const cancelled: boolean = isCancelled(row);
    const abandoned: boolean = isAbandoned(row);
    const discarded: boolean = isDiscarded(row);
    const aging: boolean|null = inAgingCohort(row);
    const category: ReturnType<typeof effectiveStatusCategoryWithConfig> = effectiveStatusCategory(row);
    const unrecorded: unknown = isStatusUnrecorded(row);
    const excluded: unknown = isExcludedContainer(row);
    if (isGithubRow(row)) {
      // @ts-expect-error Presence of metadata does not validate its field values.
      const count: number = row.github.subIssueCount;
    }
  }
  getCompleted(getFilteredRowsExcept('type'));
  getCompleted(getFilteredRowsIgnoringDate('type'));
  getCompleted(memoFilteredRows(null, true));
  getCompleted(getChartRows('throughput'));
  flaggedWipRows(getFilteredRowsExcept('type'));
  const admitted: boolean = filterRow(state.rows[0]);
  const window: ForecastDateWindow|null = presetWindow('30d');
  if (window) withinChartWindow(rows[0], window);

  // @ts-expect-error The actual predicate cannot supply an incompatible result.
  const incompatiblePredicate: typeof isCompleted = () => 'delivered';
  // @ts-expect-error Single-value keys cannot claim multi-value membership.
  state.filterableCols = [{ key: 'type', multi: true, label: 'Type', values: [] }];
  // @ts-expect-error Multi-value keys must declare their multi-value branch.
  state.filterableCols = [{ key: 'labels', multi: false, label: 'Labels', values: [] }];
  // @ts-expect-error Descriptor values retain their string domain at the real consumer.
  state.filterableCols = [{ key: 'type', label: 'Type', values: [42] }];
  // @ts-expect-error The completed cohort consumer requires actual issue rows.
  getCompleted(['not a row']);
  // @ts-expect-error Filter descriptors are produced from issue rows, not strings.
  buildFilterColumns(['not a row']);
  // @ts-expect-error Shared memo results cannot be mutated by consumers.
  getFilteredRowsExcept('type').push(rows[0]);
  // @ts-expect-error Date-independent memo results are readonly too.
  getFilteredRowsIgnoringDate('type').sort();

  const primitiveGithubMarker: {github: 0|false|string|null} = {github: 0};
  if (isGithubRow(primitiveGithubMarker)) {
    const present: 0|false|string = primitiveGithubMarker.github;
    // @ts-expect-error The guard proves presence alone, including primitive markers.
    const metadata: Record<string, unknown> = primitiveGithubMarker.github;
  }
}
