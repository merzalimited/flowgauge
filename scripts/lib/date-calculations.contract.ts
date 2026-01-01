// Compile-only calls to the production script globals; no ambient replacements.
const dateSlashOrder: SlashDateOrder = 'dmy';
const datePartsResult: JiraDateParts|typeof DATE_OVERFLOW|null = parseJiraDateParts('13/6/25', dateSlashOrder);
parseJiraDateParts('2025-10-28', 'mdy');
if (datePartsResult !== null && datePartsResult !== DATE_OVERFLOW) {
  const dateYear: number = datePartsResult[0];
  const datePartsTuple: JiraDateParts = datePartsResult;
  // @ts-expect-error Local date components are readonly.
  datePartsTuple[0] = dateYear;
}
const dateFrozenRows: readonly (Readonly<Record<string, unknown>>|null|undefined)[] = [
  { Created: '13/6/25', Summary: 42 }, null, undefined,
];
const dateOrderResult: { order: SlashDateOrder, detection: SlashDateDetection }
  = calculateSlashDateOrder(dateFrozenRows, 'dmy');
calculateSlashDateOrder(null, null);
calculateSlashDateOrder(undefined, { invalid: true });

// @ts-expect-error Parsing takes a string, not an unchecked cell.
parseJiraDateParts(42, 'mdy');
// @ts-expect-error The wrapper must handle missing cells before parsing.
parseJiraDateParts(null, 'mdy');
// @ts-expect-error Slash order is the two-value domain.
parseJiraDateParts('05/06/2025', 'ymd');
// @ts-expect-error A result must be narrowed past null and the rejection sentinel.
const dateRequiredParts: JiraDateParts = parseJiraDateParts('05/06/2025', 'mdy');
if (datePartsResult !== null) {
  // @ts-expect-error Excluding null alone still leaves the rejection sentinel.
  const dateUncheckedSentinel: JiraDateParts = datePartsResult;
}
// @ts-expect-error Date detection excludes unrecognized values.
const dateInvalidDetection: 'unknown' = dateOrderResult.detection;
