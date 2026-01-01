// ============================================================================
// WORK ITEM TYPE VOCABULARY
// ============================================================================
// The one place a type name is given a level, keyed by source because the same name sits at a
// different level in another tool (a Jira Task is a work item, an Azure DevOps Task a child split).
// Only `parent`, `child-split` and `defect` drive behaviour: `work-item`, `unknown` and a name a
// source does not list are all counted. `unknown` records a documented name whose page states no
// level. Nothing at the top level of this piece reads another piece, so it loads alone in the
// Node suite.
const WORK_ITEM_TYPES = {
  // https://support.atlassian.com/jira-cloud-administration/docs/what-are-issue-types/
  // House: Initiative (the parent rule treats it so), Defect (the bug figures count it), and
  // Sub-task, the spelling Jira exports carry.
  jira: [
    { name: 'Epic', level: 'parent' },
    { name: 'Initiative', level: 'parent' },
    { name: 'Story', level: 'work-item' },
    { name: 'Task', level: 'work-item' },
    { name: 'Bug', level: 'defect' },
    { name: 'Defect', level: 'defect' },
    { name: 'Incident', level: 'defect' },
    { name: 'Subtask', level: 'child-split' },
    { name: 'Sub-task', level: 'child-split' },
    { name: 'Change', level: 'unknown' },
    { name: 'IT help', level: 'unknown' },
    { name: 'New feature', level: 'unknown' },
    { name: 'Problem', level: 'unknown' },
    { name: 'Service request', level: 'unknown' },
    { name: 'Service request with approval', level: 'unknown' },
    { name: 'Support', level: 'unknown' },
  ],
  // https://docs.github.com/en/issues/tracking-your-work-with-issues/configuring-issues/managing-issue-types-in-an-organization
  // https://docs.github.com/en/issues/using-labels-and-milestones-to-track-work/managing-labels
  // `labels` are the lower-case bare labels that type an issue with no native type. House: Epic,
  // Story, Chore and Improvement. GitHub names no child split: hierarchy is by sub-issues, whatever
  // the type.
  github: [
    { name: 'Bug', level: 'defect', labels: ['bug'] },
    { name: 'Task', level: 'work-item', labels: ['task'] },
    { name: 'Feature', level: 'work-item', labels: ['feature', 'enhancement'] },
    { name: 'Epic', level: 'parent', labels: ['epic'] },
    { name: 'Story', level: 'work-item', labels: ['story', 'user story'] },
    { name: 'Chore', level: 'work-item', labels: ['chore'] },
    { name: 'Improvement', level: 'work-item', labels: ['improvement'] },
    { name: 'Documentation', level: 'work-item', labels: ['documentation'] },
  ],
  // https://learn.microsoft.com/en-us/azure/devops/boards/work-items/guidance/choose-process?view=azure-devops
  // https://learn.microsoft.com/en-us/azure/devops/organizations/settings/show-bugs-on-backlog?view=azure-devops
  // Keyed by process because Issue differs between them. Bug is unknown where its level is a
  // team setting. No house entries.
  'azure-devops-basic': [
    { name: 'Epic', level: 'parent' },
    { name: 'Issue', level: 'work-item' },
    { name: 'Task', level: 'child-split' },
  ],
  'azure-devops-agile': [
    { name: 'Epic', level: 'parent' },
    { name: 'Feature', level: 'parent' },
    { name: 'User Story', level: 'work-item' },
    { name: 'Task', level: 'child-split' },
    { name: 'Bug', level: 'unknown' },
    { name: 'Issue', level: 'unknown' },
    ...azureDevopsHiddenTypes(),
  ],
  'azure-devops-scrum': [
    { name: 'Epic', level: 'parent' },
    { name: 'Feature', level: 'parent' },
    { name: 'Product Backlog Item', level: 'work-item' },
    { name: 'Task', level: 'child-split' },
    { name: 'Bug', level: 'unknown' },
    { name: 'Impediment', level: 'unknown' },
    ...azureDevopsHiddenTypes(),
  ],
  'azure-devops-cmmi': [
    { name: 'Epic', level: 'parent' },
    { name: 'Feature', level: 'parent' },
    { name: 'Requirement', level: 'work-item' },
    { name: 'Task', level: 'child-split' },
    { name: 'Bug', level: 'unknown' },
    { name: 'Change Request', level: 'unknown' },
    { name: 'Issue', level: 'unknown' },
    { name: 'Risk', level: 'unknown' },
    { name: 'Review', level: 'unknown' },
    ...azureDevopsHiddenTypes(),
  ],
  // https://linear.app/docs/parent-and-sub-issues
  // Linear has no issue types and its sub-issues are a relation. These three are labels the page
  // does not confirm as starter labels. No house entries.
  linear: [
    { name: 'Bug', level: 'unknown' },
    { name: 'Feature', level: 'unknown' },
    { name: 'Improvement', level: 'unknown' },
  ],
  // https://docs.gitlab.com/user/work_items/
  // Task is unknown because its level under Issue is not confirmed. No house entries.
  gitlab: [
    { name: 'Epic', level: 'parent' },
    { name: 'Issue', level: 'work-item' },
    { name: 'Task', level: 'unknown' },
    { name: 'Objective', level: 'unknown' },
    { name: 'Key Result', level: 'unknown' },
    { name: 'Test case', level: 'unknown' },
    { name: 'Incident', level: 'unknown' },
  ],
  // https://www.shortcut.com/help/stories/stories-overview
  // Objective is unknown because it is not on the page. No house entries.
  shortcut: [
    { name: 'Epic', level: 'parent' },
    { name: 'Story', level: 'work-item' },
    { name: 'Feature', level: 'work-item' },
    { name: 'Chore', level: 'work-item' },
    { name: 'Bug', level: 'defect' },
    { name: 'Sub-task', level: 'child-split' },
    { name: 'Objective', level: 'unknown' },
  ],
};

// The types Azure DevOps hides from the backlog, shared by the three processes that have them.
function azureDevopsHiddenTypes() {
  return [
    'Test Plan', 'Test Suite', 'Test Case', 'Shared Steps', 'Shared Parameters', 'Feedback Request',
    'Feedback Response', 'Code Review Request', 'Code Review Response',
  ].map(name => ({ name, level: 'unknown' }));
}

// Maps, not object literals: a type named `constructor` or `__proto__` must MISS, never inherit a hit.
const WORK_ITEM_TYPE_LEVELS = new Map(Object.entries(WORK_ITEM_TYPES).map(([source, rows]) => [
  source, new Map(rows.map(row => [row.name.toLowerCase(), row.level])),
]));

// The level `source` gives `typeName`, or null for a name that source does not list.
/** @param {keyof typeof WORK_ITEM_TYPES} source @param {string} typeName @returns {string|null} */
function workItemTypeLevel(source, typeName) {
  // The map is constructed from every key of WORK_ITEM_TYPES.
  return (/** @type {NonNullable<ReturnType<typeof WORK_ITEM_TYPE_LEVELS.get>>} */ (WORK_ITEM_TYPE_LEVELS.get(source)))
    .get((typeName || '').trim().toLowerCase()) ?? null;
}

/** @param {{github?: unknown}} row @returns {keyof typeof WORK_ITEM_TYPES} */
function workItemTypeSource(row) {
  return isGithubRow(row) ? 'github' : 'jira';
}

// Fallback types for a GitHub issue with no native issue type, keyed by the trimmed, lower-cased
// label. A Map for the same reason as the levels: a label named `constructor` must MISS.
const GITHUB_LABEL_TYPES = new Map(
  WORK_ITEM_TYPES.github.flatMap(row => row.labels.map(label => [label, row.name])),
);
