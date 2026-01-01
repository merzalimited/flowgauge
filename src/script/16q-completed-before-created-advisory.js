// ============================================================================
// COMPLETED-BEFORE-CREATED ADVISORY
// ============================================================================
// A delivered item whose completion date is earlier than its Created date cannot be right on both
// sides, and the export cannot say which date is wrong. Its Lead Time is left empty (see
// `completionPrecedesCreated`), so it reaches no Lead Time figure. This is the export-wide notice
// for that input. Project rows with an unreliable pre-issue Done opening also reach this
// notice when no later recorded completion can date their delivery.

// Pure: { count, delivered } when at least one delivered row has a completion date earlier than
// its Created date, or Project keys with explicitly unavailable completion, else null.
// A row with no Created date is not counted.
/** @param {readonly NormalizedIssue[]} delivered @param {readonly NormalizedIssue[]} [rows] */
function detectCompletedBeforeCreated(delivered, rows = []) {
  const count = delivered.filter(r => completionPrecedesCreated(r)).length;
  const projectKeys = rows.filter(r => r.flow?.completionUnavailableReason === 'pre-issue-done').map(r => r.key);
  if (projectKeys.length) return { count, delivered: delivered.length, projectKeys };
  return count > 0 ? { count, delivered: delivered.length } : null;
}
