// @ts-check
// Keep the authored inputs self-contained for browser and VM evaluation.
export function installHeadlineFixture() {
  const DAY = 86400000;
  /** @param {number} day */
  const at = (day) => new Date(2024, 5, day, 12); // noon local time, June 2024
  /** @param {number} day */
  const midnight = (day) => new Date(2024, 5, day).getTime();
  const now = at(22);
  const coverageCutoffMs = midnight(22);

  /**
   * @param {string} key @param {string} status @param {string} statusCategory @param {string} resolution
   * @param {number} day @param {number} lead @param {Record<string, number>} tisDays
   */
  const closed = (key, status, statusCategory, resolution, day, lead, tisDays, type = 'Story') => ({
    key, type, labels: [], flagged: false, status, statusCategory, resolution,
    created: new Date(at(day).getTime() - lead * DAY), resolved: at(day), leadTime: lead,
    timeInStatus: Object.fromEntries(Object.entries(tisDays).map(([name, days]) => [name, days * DAY])),
  });
  /**
   * @param {string} key @param {string} status @param {string} statusCategory @param {number} createdDay
   * @param {boolean} flagged
   */
  const open = (key, status, statusCategory, createdDay, flagged) => ({
    key, type: 'Story', labels: [], flagged, status, statusCategory, resolution: '',
    created: at(createdDay), resolved: null, leadTime: null, timeInStatus: {},
  });

  const rows = [
    closed('D-1', 'Done', 'Done', 'Done', 17, 4, { Backlog: 1, Doing: 2, Review: 1 }),
    closed('D-2', 'Done', 'Done', 'Done', 17, 6, { Backlog: 2, Doing: 3, Review: 1 }),
    closed('D-3', 'Done', 'Done', 'Done', 19, 8, { Backlog: 3, Doing: -1, Review: 1 }),
    closed('D-4', 'Review', 'To Do', 'Done', 20, 10, { Backlog: 9, Doing: 1 }),
    closed('D-5', 'Done', 'To Do', 'Fixed', 20, 12, { Backlog: 6, Doing: 3, Review: 3 }),
    closed('D-6', 'Done', 'To Do', 'Fixed', 20, 9, { Backlog: 7, Review: 2 }),
    open('W-1', 'Review', 'To Do', 12, true),
    open('W-2', 'Doing', 'To Do', 15, true),
    open('W-3', 'Doing', 'In Progress', 18, false),
    closed('X-1', 'Cancelled', 'Done', "Won't Do", 21, 2, {}),
    closed('X-2', 'Rejected', 'Done', '', 21, 2, {}, 'Bug'),
    closed('X-3', 'Cancelled', 'Done', "Won't Do", 21, 4, { Doing: 2 }, 'Task'),
    closed('X-4', 'Cancelled', 'Done', "Won't Do", 21, 3, { Backlog: 3 }),
    closed('X-5', 'Cancelled', 'Done', "Won't Do", 21, 3, { Backlog: 1, Review: 1 }),
    closed('X-6', 'Cancelled', 'Done', "Won't Do", 21, 5, { Backlog: 2, Doing: 1 }, 'Bug'),
  ];

  const configurations = {
    A: {
      inputFormat: 'snapshot',
      workflowConfig: {
        completionRule: 'resolutionDone', abandonedRule: 'abandoned',
        statusCategoriesById: { Backlog: 'todo', Doing: 'active', Review: 'wait', Done: 'done' },
        statusCategoriesKeyedByName: true,
        inferredCategoryBaseline: { Backlog: 'todo', Doing: 'active', Review: 'done', Done: 'done' },
      },
    },
    B: {
      inputFormat: 'transitions',
      workflowConfig: {
        completionRule: 'both', abandonedRule: 'discarded',
        statusCategoriesById: { Backlog: 'todo', Doing: 'wait', Review: 'active', Done: 'done' },
        statusCategoriesKeyedByName: false,
        inferredCategoryBaseline: {},
      },
    },
  };

  /** @param {string} inputFormat */
  const settingsFor = (inputFormat) => ({
    throughputPeriod: 'day', sleConfidence: 85, trendWindowDays: 14, inputFormat, isGithubProject: false,
    dcWindow: 4, dcGreenRatio: 0.95, dcAmberRatio: 0.8, abandonedConcentrationThreshold: 50,
  });

  /** @type {any} */ (globalThis).headlineFixture = { rows, configurations, settingsFor, now, coverageCutoffMs, DAY, at, midnight, closed };
}
