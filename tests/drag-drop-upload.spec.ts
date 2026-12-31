import { test, expect } from '@playwright/test';
import fs from 'fs';
import { INDEX_HTML, CONSTANT_CSV, stubDesktopRuntime } from './_helpers';

// A document-level drop routes the file through parseCSV and prevents the browser
// from navigating to the file. Dragging a file over the empty state highlights it.
// The start screen's Upload a Jira CSV button opens a file chooser and loads the chosen file.
//
// Mutation-proof: remove the drop handler's preventDefault + parseCSV → the event is no
// longer defaultPrevented and the dashboard never loads, failing both assertions.

test.describe('Drag-and-drop CSV upload', () => {
  test('dropping a CSV loads it and prevents the browser from navigating away', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#fileInput')).toBeAttached();

    const prevented = await page.evaluate(() => {
      const csv = [
        'Issue key,Summary,Status,Status Category,Resolution,Created,Resolved',
        'TEST-1,Thing,Done,Done,Done,01/Jan/25 9:00 AM,02/Jan/25 9:00 AM',
      ].join('\n');
      const dt = new DataTransfer();
      dt.items.add(new File([csv], 'dropped.csv', { type: 'text/csv' }));
      const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      document.dispatchEvent(ev);
      return ev.defaultPrevented;
    });

    // The browser's destructive default (navigate to the file) was prevented.
    expect(prevented).toBe(true);
    // ...and the dropped CSV actually loaded the dashboard.
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    const rows = await page.evaluate(() => state.rows.length);
    expect(rows).toBe(1);
  });

  test('dragging a file over the page shows a drop affordance on the empty state', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#emptyState')).toBeVisible();

    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'x.csv', { type: 'text/csv' }));
      document.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(page.locator('#emptyState')).toHaveClass(/drag-over/);
  });

  // The dragover handler's e.preventDefault() is what tells the browser "this element
  // accepts a drop" — without it the 'drop' event never fires in a real browser, so the
  // whole feature is dead even though test 1 (which dispatches 'drop' directly) would
  // still pass. Guard the preventDefault on dragover itself.
  //
  // Mutation-proof: delete `e.preventDefault();` from the dragover handler in wireDropZone
  // → defaultPrevented flips to false here while every other test stays green.
  test('dragging a file over the page lets the browser accept the drop (preventDefault)', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#emptyState')).toBeVisible();

    const prevented = await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'x.csv', { type: 'text/csv' }));
      const ev = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      document.dispatchEvent(ev);
      return ev.defaultPrevented;
    });

    // preventDefault on dragover is the "droppable" signal the browser needs to fire 'drop'.
    expect(prevented).toBe(true);
  });

  // isFileDrag() must REJECT a non-file drag (e.g. selecting text, dragging a link): no
  // preventDefault (so the browser keeps its own behaviour), no hover affordance, no parse.
  // A drag whose dataTransfer types don't include "Files" must be left entirely alone.
  //
  // Mutation-proof: make isFileDrag always true (`const isFileDrag = e => true;`) → this
  // text-only dragover would then be treated as a file drag, flipping defaultPrevented to
  // true AND adding the drag-over class; both assertions catch it.
  test('a non-file drag (text, no Files type) is ignored — no preventDefault, no affordance', async ({ page }) => {
    await page.goto(INDEX_HTML);
    await expect(page.locator('#emptyState')).toBeVisible();

    const result = await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'just some dragged text'); // types == ['text/plain'], no 'Files'
      const ev = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      document.dispatchEvent(ev);
      return {
        prevented: ev.defaultPrevented,
        hasDragOver: document.getElementById('emptyState')!.classList.contains('drag-over'),
      };
    });

    // A non-file drag is none of the dashboard's business: the browser keeps its default…
    expect(result.prevented).toBe(false);
    // …and the empty state shows no drop affordance.
    expect(result.hasDragOver).toBe(false);
  });

  // Mutation-proof: remove the uploadCsvBtn click listener → no file chooser opens and the
  // filechooser wait times out, failing the test.
  test('Upload a Jira CSV on the desktop start screen loads the chosen file', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML);

    // The chooser wait is registered before the click, so the file chooser cannot open unseen.
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Upload a Jira CSV' }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles(CONSTANT_CSV);

    // The first data row's issue key, read from the fixture itself (second line, second column).
    const firstKey = fs.readFileSync(CONSTANT_CSV, 'utf8').split('\n')[1].split(',')[1];
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#fileStatus')).toContainText('jira_constant_throughput');
    const keys = await page.evaluate(() => state.rows.map((r: { key: string }) => r.key));
    expect(keys).toContain(firstKey);

    // The desktop app never shows the web demo's download links.
    await expect(page.locator('#headerDesktopLink')).toHaveCount(0);
    await expect(page.locator('#startDesktopLink')).toHaveCount(0);
  });
});
