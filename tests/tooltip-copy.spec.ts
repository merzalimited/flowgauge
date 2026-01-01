import { test, expect } from '@playwright/test';
import path from 'path';
import { restoreDistributionStrips, figure, INDEX_HTML, loadDashboard } from './_helpers';

// KPI help stays concise in the dashboard and durable teaching routes to
// static Coach guides. The expected copy and routes below come from the approved
// KPI hierarchy, not from the production model.
// A transition import renders all ten audited KPI triggers, including Reopened.
const TRANSITIONS_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions.csv');

test.describe('Tooltip copy — short KPI help and Coach teaching', () => {
  test.beforeEach(async ({ page }) => {
    // The distribution strips are behind Customise by default; this spec tests
    // the strips themselves, so it opts back in through the saved-layout path.
    await restoreDistributionStrips(page);
    await loadDashboard(page, TRANSITIONS_CSV);
  });

  test('KPI help stays short and routes durable aliases and teaching to Coach', async ({ page }) => {
    const expected = [
      {
        label: 'Net Flow',
        tip: 'Are you delivering as fast as new work arrives? 100 = balanced; under 100 = work piling up; over 100 = backlog draining.',
        coachGuide: 'net-flow',
        coachLink: 'How to read Net Flow → Coach',
      },
      {
        label: 'Flow Efficiency',
        tip: 'Of the time from work start to delivered, the share spent actively worked on rather than waiting. Low is normal, but falling means queues are growing.',
        coachGuide: 'flow-efficiency',
        coachLink: 'How to read Flow Efficiency → Coach',
      },
      {
        label: 'Service Level Expectation (SLE)',
        tip: 'Your evidence-based delivery quote: 85% of items finish within this many days of starting work. Use it to answer “when will it be done?” from your own history instead of an estimate.',
        coachGuide: 'sle',
        coachLink: 'How to use the SLE → Coach',
      },
      {
        label: 'Lead Time distribution',
        tip: 'How long the requester waited: the full time on the calendar from created to delivered, backlog and all waits included. The spacing of the markers is the story: a tight cluster = predictable delivery; a wide gap up to the 95th/98th = a heavy tail of slow outliers.',
        coachGuide: 'lead-time',
        coachLink: 'How to read Lead Time → Coach',
      },
      {
        label: 'Lead Time',
        tip: 'How long the requester waited: the full time on the calendar from created to delivered, backlog and all waits included. The 85th percentile is the safer planning bound; the median in the full details is the typical wait.',
        coachGuide: 'lead-time',
        coachLink: 'How to read Lead Time → Coach',
      },
      {
        label: 'Wait Time',
        tip: 'Time finished items spent parked in wait columns while in progress (waiting for review, ready for test). Flow Efficiency shows this waste as a percentage; this is the same waste as time.',
        coachGuide: 'wait-time',
        coachLink: 'How to read Wait Time → Coach',
      },
      {
        label: 'Cycle Time distribution',
        tip: 'How long work takes once started, as a spread: the 50th/70th/85th/95th/98th percentiles of Cycle Time. The spacing of the markers is the story: a tight cluster = predictable; a wide gap up to the 95th/98th = a heavy tail of slow outliers.',
        coachGuide: 'cycle-time',
        coachLink: 'How to read Cycle Time → Coach',
      },
      {
        label: 'Cycle Time',
        tip: 'How long work takes once you actually start it: from work start to delivered, waits in the middle included. The 85th percentile is the safer planning bound; the median in the full details is typical.',
        coachGuide: 'cycle-time',
        coachLink: 'How to read Cycle Time → Coach',
      },
      {
        label: 'Reopened',
        tip: 'Share of delivered items that left a Done status at least once after being completed, a form of rework (Kanban term) that often points at escaped defects or premature sign-off. Read it next to Cycle Time, which silently absorbs reopen loops as extra duration. A creeping rate is a signal to tighten your definition of done or QA gate.',
        coachGuide: 'reopened',
        coachLink: 'How to read Reopened work → Coach',
      },
      {
        label: 'Abandoned',
        tip: 'Work the team started, then cancelled: effort already spent that delivered nothing. A flow leak worth investigating.',
        coachGuide: 'abandoned',
        coachLink: 'Understand abandoned work → Coach',
      },
    ];

    for (const item of expected) {
      const trigger = page.locator(`#kpiRow .info-btn[aria-label="What is ${item.label}"]`);
      await expect(trigger, `${item.label} help trigger must exist exactly once`).toHaveCount(1);
      await expect(trigger).toHaveAttribute('data-tip', item.tip);
      expect(await trigger.getAttribute('data-tip-html')).toBeNull();
      await expect(trigger).toHaveAttribute('data-coach-guide', item.coachGuide);
      await expect(trigger).toHaveAttribute('data-coach-link', item.coachLink);
    }

    const tooltipAliasCounts = await page.evaluate(() => {
      const all = Array.from(document.querySelectorAll('[data-tip], [data-tip-html]'));
      const textOf = (el: Element) =>
        `${el.getAttribute('data-tip') || ''} ${el.getAttribute('data-tip-html') || ''}`;
      return {
        customer: all.filter(el => textOf(el).includes('Customer Lead Time')).length,
        system: all.filter(el => textOf(el).includes('System Lead Time')).length,
      };
    });
    expect(tooltipAliasCounts).toEqual({ customer: 0, system: 0 });

    const routeToGuide = async (label: string, guideId: string, coachLink: string) => {
      await page.locator(`#kpiRow .info-btn[aria-label="What is ${label}"]`).click();
      const popover = page.locator('#tooltipPopover');
      await expect(popover).toHaveClass(/pinned/);
      await expect(popover.locator('.tt-headline-link')).toHaveText('View full details in Coach');
      const action = popover.locator('.tt-coach-link');
      await expect(action).toHaveText(coachLink);
      await action.click();
      const guide = page.locator(`.coach-guide[data-coach-guide-id="${guideId}"]`);
      await expect(guide).toBeVisible();
      await expect(page.locator('#coachReadingPane')).toBeFocused();
      return guide;
    };

    const leadGuide = await routeToGuide('Lead Time distribution', 'lead-time', 'How to read Lead Time → Coach');
    await expect(leadGuide).toContainText('Customer Lead Time');
    await expect(leadGuide).toContainText(figure('70th'));

    const cycleGuide = await routeToGuide('Cycle Time distribution', 'cycle-time', 'How to read Cycle Time → Coach');
    await expect(cycleGuide).toContainText('System Lead Time');

    const guideAliasCounts = await page.locator('#coachPane .coach-guide').evaluateAll(guides => {
      const catalog = guides.map(guide => guide.textContent || '').join('\n');
      return {
        customer: catalog.split('Customer Lead Time').length - 1,
        system: catalog.split('System Lead Time').length - 1,
      };
    });
    expect(guideAliasCounts).toEqual({ customer: 1, system: 1 });
    expect(await page.locator('#dashboardContent').innerText()).not.toContain('Kanban University');
  });
});

// The tooltip popover's document click-listener needs the `e.target.closest &&`
// guard its focusin/focusout siblings use, or a click whose target isn't an Element
// (e.g. dispatched on `document`) throws `document.closest is not a function`.
test('tooltip click handler tolerates a non-Element event target without throwing', async ({ page }) => {
  await page.goto(INDEX_HTML);
  await expect(page.locator('#fileInput')).toBeAttached();
  // target === document (no .closest) — the exact shape the guard protects against. A listener that throws reports
  // to window `error` synchronously during the dispatch, so the same evaluate that dispatches also collects it.
  const errors = await page.evaluate(() => {
    const seen: string[] = [];
    const onError = (e: ErrorEvent) => seen.push(e.message);
    window.addEventListener('error', onError);
    document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    window.removeEventListener('error', onError);
    return seen;
  });
  expect(errors).toEqual([]);
  // MUTATION: drop the `e.target.closest &&` guard → TypeError surfaces on window error → red.
});
