import { test, expect } from '@playwright/test';
import { INDEX_HTML } from './_helpers';

// The bug figures count a type by its name alone, whichever tool the row came from: GitHub lists
// no Incident type, yet a GitHub row typed Incident still counts as a bug.
test('the bug rule counts Bug, Defect and Incident on a Jira row and a GitHub row alike and no other type', async ({ page }) => {
  await page.goto(INDEX_HTML);

  const observed = await page.evaluate(() => {
    const bugOn = (type: string) => ({ typeOnly: isBug({ type } as NormalizedIssue), withGithub: isBug({ type, github: {} } as NormalizedIssue) });
    const each = (names: string[]) => Object.fromEntries(names.map(name => [name, bugOn(name)]));
    return {
      jiraLevels: ['Bug', 'Defect', 'Incident'].map(name => workItemTypeLevel('jira', name)),
      githubIncident: workItemTypeLevel('github', 'Incident'),
      bugs: each(['Bug', 'bug', 'BUG', 'Defect', 'defect', 'DEFECT', 'Incident', 'incident', 'INCIDENT']),
      others: each(['Task', 'Story', 'Epic', 'Feature', 'Sub-task', 'Problem', '']),
    };
  });

  const counted = { typeOnly: true, withGithub: true };
  const notCounted = { typeOnly: false, withGithub: false };
  expect(observed).toEqual({
    jiraLevels: ['defect', 'defect', 'defect'],
    githubIncident: null,
    bugs: {
      Bug: counted, bug: counted, BUG: counted,
      Defect: counted, defect: counted, DEFECT: counted,
      Incident: counted, incident: counted, INCIDENT: counted,
    },
    others: {
      Task: notCounted, Story: notCounted, Epic: notCounted, Feature: notCounted,
      'Sub-task': notCounted, Problem: notCounted, '': notCounted,
    },
  });
});

const JIRA_TYPES_CSV = 'Issue key,Issue id,Issue Type,Summary,Status,Parent,Parent key,Created,Resolved\n' +
  'STORY-1,1001,Story,Login,Done,,,02/Jan/2025,10/Jan/2025\n' +
  'TASK-1,1002,Task,Rotate the keys,Done,,,03/Jan/2025,09/Jan/2025\n' +
  'SUB-1,1003,Sub-task,Wire the form,Done,1001,STORY-1,03/Jan/2025,08/Jan/2025\n' +
  'SUB-2,1004,Subtask,Style the form,Done,1001,STORY-1,03/Jan/2025,09/Jan/2025\n' +
  'BUG-1,1005,Bug,Fix the redirect,Done,,,04/Jan/2025,12/Jan/2025\n';

// A Jira Task is work the team accepted as its own item; only a sub-task is a piece split off
// from an item already counted. Mutation: placing Jira Task at `child-split` drops TASK-1.
test('a Jira Task counts in delivery figures by default and a Sub-task is left out', async ({ page }) => {
  await page.goto(INDEX_HTML);
  await page.evaluate((text) => parseCSVFromText(text, 'types.csv', false), JIRA_TYPES_CSV);
  await expect(page.locator('#dashboardContent')).toBeVisible();
  const counted = () => page.evaluate(() => state.filtered.map((r: any) => r.key));
  const toggle = page.locator('#excludeSubtasksToggle');
  const bar = page.locator('#activeFiltersBar');

  expect(await counted()).toEqual(['STORY-1', 'TASK-1', 'BUG-1']);
  expect(await page.evaluate(() => state.childSplitExclusion)).toBe('by-level');
  await expect(toggle).toBeChecked();

  await page.evaluate(() => { (window as any).openFiltersDrawer(); });
  await toggle.uncheck();
  expect(await counted()).toEqual(['STORY-1', 'TASK-1', 'SUB-1', 'SUB-2', 'BUG-1']);
  await expect(bar).toContainText('including sub-tasks');

  await toggle.check();
  expect(await counted()).toEqual(['STORY-1', 'TASK-1', 'BUG-1']);
  await expect(bar).not.toContainText('including sub-tasks');
});
