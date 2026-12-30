import { test, expect, type Page, type Browser, type Locator, type FileChooser } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import AxeBuilder from '@axe-core/playwright';

export { externalSubresources } from '../scripts/lib/artifact-html.mjs';
export { figure } from '../scripts/lib/figure.mjs';

// Shared fixture paths for the idle-prebuild deferred-chart specs
// (idle-prebuild.spec.ts, 'Deferred chart registry' in chart-lifecycle.spec.ts) — both loaded the same
// full-TiS fixture against the same index.html; defined once here so the two
// specs can't silently diverge.
export const INDEX_HTML = 'file://' + path.resolve(__dirname, '..', 'index.html');
export const FIXTURE_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_anonymised.csv');
export const SHOWCASE_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_demo_showcase.csv');
export const SMALL_FIXTURE_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_anonymised_small.csv');
export const CONSTANT_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_constant_throughput.csv');

export async function openTools(page: Page): Promise<void> {
  const btn = page.locator('#toolsBtn');
  if (await btn.getAttribute('aria-expanded') === 'false') await btn.click();
  await expect(btn).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#toolsPanel')).toHaveClass(/\bopen\b/);
  await expect(page.locator('#toolsPanel')).toHaveJSProperty('inert', false);
}

// Points lie just inside a centered 24px square.
export const MINIMUM_TARGET_CORNERS = [[-11.9, -11.9], [11.9, -11.9], [-11.9, 11.9], [11.9, 11.9]] as const;

// Keyboard-operability of an upload control: press Enter on the focused button
// and capture the file chooser it opens. Factored out of the two upload specs
// (accessibility, page-footer) that share this race-prone shape.
//
// Two ordered guards kill the ~1-in-N flake seen under parallel suite load:
//   1. Register the filechooser waiter FIRST. Playwright enables file-chooser
//      interception (Page.setInterceptFileChooserDialog) asynchronously the
//      moment that listener is added. CDP commands are FIFO per session, so the
//      focus round-trips below are queued AFTER the enable — by the time they
//      resolve, interception is live. (Promise.all / register-then-immediately-
//      press leaves the enable racing the keypress, so the native dialog can
//      escape uncaught — that was the residual flake.)
//   2. await toBeFocused() — confirms focus actually settled in the browser
//      (not just the CDP ack) before Enter, and doubles as the ordered barrier
//      that lets the interception-enable land.
export async function pressEnterForChooser(page: Page, btn: Locator): Promise<FileChooser> {
  const chooserPromise = page.waitForEvent('filechooser'); // register first → interception starts enabling
  await btn.focus();
  await expect(btn).toBeFocused();                          // settle focus + ordered barrier for the enable
  await page.keyboard.press('Enter');
  return chooserPromise;
}

// Stub the Tauri v2 desktop runtime BEFORE the page script parses, flipping the
// IS_DESKTOP probe true (it reads window.__TAURI__.core.invoke at parse time —
// see desktop-seam.spec.ts, which also pins the v1/partial shapes and so keeps
// its shape-specific stubs inline). The ONE bare-stub helper for specs that just
// need "the desktop build": if the probe's shape ever changes again (it already
// went v1 .invoke → v2 .core.invoke), this is the single place to update.
export async function stubDesktopRuntime(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = { core: { invoke: () => {} } };
  });
}

// One entry of a desktop script. `ok` is what the command answers and `err` what it rejects with. `hold` keeps the
// answer pending until it is released, `later` delivers it one macrotask after the call instead of at once, and
// `repeat` lets the last entry of a command listed in `once` answer its later calls too.
export type DesktopStep = { ok?: unknown; err?: unknown; hold?: boolean; later?: boolean; repeat?: boolean };

// One domain's own replies. `entry` names the script entry that answers a command, the command itself by default.
// `once` lists the commands that refuse a call past their list. `reply` runs when a call arrives, `n` counting the
// calls that entry has answered from 1: a value answers it, a throw refuses it, a function is run for the answer when
// it is delivered, and undefined leaves the call to the script.
export type DesktopAnswers<S extends DesktopStep> = {
  entry?: (cmd: string) => string;
  once?: string[];
  reply?: (call: { cmd: string; args: any; step: S | undefined; n: number }) => unknown;
};

// The Tauri v2 runtime, stubbed before the page parses and answering each command from `script`: a list answers its
// entries in turn and repeats the last, each answer a fresh copy, and an unlisted command answers null. Every call is
// recorded as { cmd, args } on the window array named by `calls`. A test drives the rest through window.__desktop:
//   held()               how many answers have been held so far, released or not
//   release(which, err)  settles held answers, rejecting them with `err` when given: a number is the index-th held, a
//                        command its oldest still held, and nothing every one
//   script(updates)      replaces the entries it names and starts each from its first answer
//   progress(message)    posts a message on every core.Channel the page made
// `answers` runs in the page, so it can use only `arg` and what the page holds. It goes into the same init script
// because Playwright leaves the order of several undefined.
export async function installDesktopScript<S extends DesktopStep, A = undefined>(page: Page, script: Record<string, S | S[]>,
  { calls, answers, arg }: { calls: string; answers?: (arg: A) => DesktopAnswers<S>; arg?: A }) {
  const install = (script: Record<string, S | S[]>, callsName: string, answers: ((arg: A) => DesktopAnswers<S>) | undefined, arg: A) => {
    const w = window as unknown as Record<string, unknown>;
    const calls: { cmd: string; args: unknown }[] = [];
    w[callsName] = calls;
    const places: Record<string, number> = {};
    const held: { cmd: string; released: boolean; settle: (err?: unknown) => void }[] = [];
    const channels: { onmessage?: (message: unknown) => void }[] = [];
    const releaseOne = (h: typeof held[number], err: unknown) => {
      if (h.released) return;
      h.released = true;
      h.settle(err);
    };
    w.__desktop = {
      held: () => held.length,
      release: (which?: number | string, err?: unknown) => {
        if (which === undefined) { for (const h of held) releaseOne(h, err); return; }
        if (typeof which === 'number' && held[which] === undefined) throw new Error(`no answer is held at index ${which}`);
        const one = typeof which === 'number' ? held[which] : held.find((h) => h.cmd === which && !h.released);
        if (one) releaseOne(one, err);
      },
      script: (updates: Record<string, S | S[]>) => {
        for (const [cmd, entry] of Object.entries(updates)) { script[cmd] = entry; places[cmd] = 0; }
      },
      progress: (message: unknown) => { for (const channel of channels) channel.onmessage?.(message); },
    };
    const domain = answers?.(arg) ?? {};
    class Channel { constructor() { channels.push(this); } }
    w.__TAURI__ = {
      core: {
        Channel,
        invoke: (cmd: string, args: unknown) => {
          calls.push({ cmd, args });
          const key = domain.entry?.(cmd) ?? cmd;
          const list = script[key] === undefined ? [] : [script[key]].flat() as S[];
          const n = (places[key] || 0) + 1;
          places[key] = n;
          const step: S | undefined = list[Math.min(n, list.length) - 1];
          if (step && n > list.length && !step.repeat && domain.once?.includes(cmd)) {
            return Promise.reject({ kind: 'stub', error: `${cmd} has no scripted answer left for call ${n}` });
          }
          let deliver: () => unknown;
          try {
            const own = domain.reply?.({ cmd, args, step, n });
            if (own === undefined && step?.err !== undefined) throw step.err;
            const answer = own !== undefined ? own : step ? structuredClone(step.ok) : null;
            deliver = typeof answer === 'function' ? answer as () => unknown : () => answer;
          } catch (error) { deliver = () => { throw error; }; }
          return new Promise((resolve, reject) => {
            const settle = (err?: unknown) => {
              if (err !== undefined) { reject(err); return; }
              try { resolve(deliver()); } catch (error) { reject(error); }
            };
            if (step?.hold) held.push({ cmd, released: false, settle });
            else if (step?.later) setTimeout(() => settle(), 0);
            else settle();
          });
        },
      },
    };
  };
  await page.addInitScript({ content: `(${install})(${JSON.stringify(script)}, ${JSON.stringify(calls)}, ${answers}, ${JSON.stringify(arg)});` });
}

let usageReferenceEngineSource: string | undefined;

// Gives the page window.usageReferenceEngine, which a stub calls to answer the usage commands from a store.
export async function injectUsageReferenceEngine(page: Page) {
  usageReferenceEngineSource ??= fs.readFileSync(path.resolve(__dirname, '_usage-reference-engine.js'), 'utf8');
  await page.addInitScript({ content: `${usageReferenceEngineSource}\nwindow.usageReferenceEngine = usageReferenceEngine;` });
}

// The desktop script for the usage-file specs. window.__usageRelease(index) settles the index-th held answer in the
// order they were held, and with no index every held answer.
//
// The usage commands answer as Rust does: `{ store: text }` on usage_extent sets the store the view reads and answers
// its extent, usage_summary answers the summary of the query it is sent over that store as the page receives it, and
// usage_page answers the page of the list it is sent, all worked out by the reference engine in the browser's own time
// zone. A usage_extent list repeats its last entry. A usage_summary list holds one entry per call, in order, an entry of
// `{}` answering from the store; a call past the list is refused unless the last entry is marked `repeat`. A script with
// no usage_summary answers every call from the store. A usage_read entry, `text` or a string `ok` as its file's text, is
// the older spelling of a usage_extent script.
//
// The store's revision rises each time its text changes. usage_extent answers it, and usage_summary and usage_page refuse
// another revision `usage-changed`. A `{ store: text }` on usage_regenerate sets the store when that answer is delivered,
// so a held run commits at its release, and an `err` beside it is thrown after the commit, as by a run that saved and then
// failed; a repeated usage_extent entry then answers the store as it stands.
export type UsageAnswer = DesktopStep & { text?: string; store?: string };
export type UsageScript = Record<string, UsageAnswer | UsageAnswer[]>;

export const usageAnswers = (settings: Record<string, string>): DesktopAnswers<UsageAnswer> => {
  for (const [key, value] of Object.entries(settings)) localStorage.setItem(key, value);
  const w = window as unknown as Record<string, any>;
  w.__usageHeld = w.__desktop.held;
  w.__usageRelease = w.__desktop.release;
  const answered: { cmd: string; answer: unknown }[] = [];
  w.__usageAnswers = answered;
  let store: string | null = null;
  let revision = 0;
  const commit = (text: string) => {
    if (text !== store) revision++;
    store = text;
  };
  let extentStep: UsageAnswer | undefined;
  const engine = () => (w.__usageEngine ??= w.usageReferenceEngine());
  // Mirrors Rust's `UsageQuery` refusal: a Day before 1970 or a zone entry before 0 fails to deserialise, and the invoke rejects with a message, not a `UsageFailure`.
  const refusedQuery = (query: any) => {
    const dates = [query.range, query.baseline, query.comparison].flatMap((span) => (span?.kind === 'between' ? [span.from, span.to] : [])).concat(query.today, query.costDay ?? []);
    return dates.some((date: string) => date < '1970-01-01') || query.zone.some(({ fromMs }: { fromMs: number }) => fromMs < 0);
  };
  return {
    once: ['usage_summary'],
    reply: ({ cmd, args, step }) => {
      if (cmd === 'usage_regenerate' && step?.store !== undefined) {
        const { ok, err, store: saved } = step;
        return () => {
          commit(saved);
          if (err !== undefined) throw err;
          return structuredClone(ok);
        };
      }
      const reads = cmd === 'usage_summary' || cmd === 'usage_page';
      if (!reads && cmd !== 'usage_extent') return undefined;
      if (reads && args?.query && refusedQuery(args.query)) throw `invalid args \`query\` for command \`${cmd}\`: a date before 1970 or a zone entry before 0`;
      if (step?.err !== undefined || (step === undefined && !reads)) return undefined;
      let answer: unknown;
      if (cmd === 'usage_extent' && step?.store !== undefined) {
        if (step !== extentStep) commit(step.store);
        extentStep = step;
        answer = { ...engine().extent(store), revision };
      } else if (reads && step?.ok === undefined) {
        if (store === null) throw { kind: 'stub', error: `${cmd} was called before usage_extent set a store` };
        if (args.revision !== revision) throw { kind: 'usage-changed' };
        const summary = engine().summary(args.query, store);
        answer = cmd === 'usage_summary' ? engine().wire(summary, args.query, store) : engine().page(summary, args.query, args.list, args.offset);
      }
      if (cmd !== 'usage_page') answered.push({ cmd, answer: answer === undefined ? step?.ok : answer });
      return answer;
    },
  };
};

export async function installUsageStub(page: Page, script: UsageScript, settings: Record<string, string> = {}) {
  const textOf = (a: UsageAnswer) => (typeof (a.text ?? a.ok) === 'string' ? (a.text ?? a.ok) as string : undefined);
  const { usage_extent: extent, usage_read: read, usage_regenerate: run } = script;
  const files = [extent ?? [], read ?? [], run ?? []].flat();
  if (files.some((a) => a.store !== undefined || textOf(a) !== undefined)) await injectUsageReferenceEngine(page);
  const table = extent === undefined && read !== undefined
    ? { ...script, usage_extent: [read].flat().map((a) => (textOf(a) === undefined ? a : { ...a, store: textOf(a) })) }
    : script;
  await installDesktopScript(page, table, { calls: '__usageCalls', answers: usageAnswers, arg: settings });
}

// The arguments of every call installUsageStub recorded for `cmd`, in order (null for none).
export const usageCallsOf = (page: Page, cmd: string) =>
  page.evaluate((cmd) => (window as unknown as { __usageCalls: { cmd: string; args: unknown }[] }).__usageCalls
    .filter((c) => c.cmd === cmd).map((c) => c.args ?? null), cmd);

// The answer of every usage_extent or usage_summary call the stub worked out, in order.
export const usageAnswersOf = (page: Page, cmd: 'usage_extent' | 'usage_summary') =>
  page.evaluate((cmd) => (window as unknown as { __usageAnswers: { cmd: string; answer: unknown }[] }).__usageAnswers
    .filter((a) => a.cmd === cmd).map((a) => a.answer), cmd);

// Settles the held answer at `index` (the order answers were held in), once the page has asked for it.
export async function releaseUsage(page: Page, index: number) {
  await expect.poll(() => page.evaluate(() => (window as unknown as { __usageHeld: () => number }).__usageHeld()),
    `the page holds an answer at index ${index}`).toBeGreaterThan(index);
  await page.evaluate((index) => (window as unknown as { __usageRelease: (index: number) => void }).__usageRelease(index), index);
}

// Clicking the desktop's Usage view tab shows the Usage view. The view tabs need a board, so one is loaded first when none is.
export async function showUsageTab(page: Page) {
  if (!await page.locator('body').evaluate((body) => body.classList.contains('has-data'))) {
    // Cleared first, because the input ignores a repeat.
    await page.locator('#fileInput').setInputFiles([]);
    await page.locator('#fileInput').setInputFiles(CONSTANT_CSV);
    await expect(page.locator('body')).toHaveClass(/\bhas-data\b/);
  }
  await page.locator('#tabStrip').getByRole('button', { name: 'Usage', exact: true }).click();
  await expect(page.locator('#usageView')).toBeVisible();
}

// Ejecting the loaded board hides the Usage view and the view tabs and returns to the start screen.
export async function ejectToStart(page: Page) {
  await page.locator('.file-chip__eject').click();
  await expect(page.locator('#emptyState')).toBeVisible();
  await expect(page.locator('#usageView')).toBeHidden();
}

// Loads a GitHub repository, a board Usage has no work items for.
export async function loadRepositoryBoard(page: Page) {
  const read: unknown = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'fixtures', 'github-repository-current.json'), 'utf8')).metricRead;
  expect(await page.evaluate((read) => {
    const { ok } = commitDataset({ ...GITHUB_REPOSITORY_SOURCE.map(read as GithubRepositoryRead).dataset!, fresh: true });
    renderDashboard();
    setFileStatus('', 'Repository');
    return ok;
  }, read)).toBe(true);
  await expect(page.locator('body')).toHaveClass(/\bhas-data\b/);
}

// The Usage scope bar's picks. A repository is picked from the Repository panel's row of that exact name; a range is a
// pill (7d, 14d, 30d) or a More ranges choice; a tool is the Tool pill of that exact name.
export async function pickUsageRepo(page: Page, label: string) {
  const panel = page.locator('#usageRepoPanel');
  if (await panel.isHidden()) await page.locator('#usageRepo').click();
  await panel.getByRole('button', { name: label, exact: true }).click();
  await expect(panel).toBeHidden();
}

export async function pickUsageRange(page: Page, range: '7d' | '14d' | '30d' | 'All time' | 'From a date') {
  if (range === 'All time' || range === 'From a date') await page.locator('#usageRangeMore').selectOption({ label: range });
  else await page.locator('#usageRangePills').getByRole('button', { name: range, exact: true }).click();
}

export async function pickUsageTool(page: Page, label: string) {
  await page.locator('#usageToolPills').getByRole('button', { name: label, exact: true }).click();
}

// The Usage sub-view switch: picks the sub-view of that exact name and waits for its button to read pressed.
export async function pickUsageSubview(page: Page, name: 'Overview' | 'Delivery & PRs' | 'Activity & Details') {
  const button = page.locator('#usageSubviews').getByRole('button', { name, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

// Chart.js's tooltip is real on a mounted chart but absent from the page's MountedChart declaration (chart-payloads.d.ts:MountedChart).
export type ChartTooltip = { getActiveElements(): { index: number }[]; title: string[]; body: { lines: string[] }[]; footer: string[] };

// Point in the plot at bar `index`'s column (or its row on a horizontal chart), even when the bar is zero.
export async function chartBarPoint(page: Page, name: string, index: number) {
  await pickUsageSubview(page, name === 'usageCostTrendChart' ? 'Overview' : 'Activity & Details');
  await page.locator(`#${name}`).scrollIntoViewIfNeeded();
  return page.evaluate(({ name, index }) => {
    const chart = state.charts[name]!;
    const bar = chart.getDatasetMeta(0).data[index];
    const box = chart.canvas.getBoundingClientRect();
    const area = chart.chartArea;
    return chart.options.indexAxis === 'y'
      ? { x: box.left + (area.left + area.right) / 2, y: box.top + bar.y }
      : { x: box.left + bar.x, y: box.top + (area.top + area.bottom) / 2 };
  }, { name, index });
}

export async function hoverTooltip(page: Page, name: string, index: number) {
  const at = await chartBarPoint(page, name, index);
  await page.mouse.move(at.x, at.y);
  await expect.poll(() => page.evaluate((name) => (state.charts[name]! as unknown as { tooltip: ChartTooltip }).tooltip.getActiveElements().map((e) => e.index), name)).toContain(index);
  return page.evaluate((name) => {
    const tip = (state.charts[name]! as unknown as { tooltip: ChartTooltip }).tooltip;
    return { title: tip.title, lines: tip.body.flatMap((b) => b.lines), footer: tip.footer };
  }, name);
}

// The scope in force: the repository the trigger names, the pressed range pill or the More ranges choice, and the
// pressed tool pill.
export async function expectUsageScope(page: Page, scope: { repo?: string; range?: '7d' | '14d' | '30d' | 'All time' | 'From a date'; tool?: string }) {
  if (scope.repo !== undefined) await expect(page.locator('#usageRepo')).toHaveText(scope.repo);
  if (scope.range === 'All time' || scope.range === 'From a date') {
    await expect(page.locator('#usageRangeMore option:checked')).toHaveText(scope.range);
  } else if (scope.range !== undefined) {
    await expect(page.locator('#usageRangePills button[aria-pressed="true"]')).toHaveText(scope.range);
  }
  if (scope.tool !== undefined) await expect(page.locator('#usageToolPills button[aria-pressed="true"]')).toHaveText(scope.tool);
}

// Leaving Usage for another tab hides the Usage view.
export async function leaveUsageTab(page: Page, tab = 'now') {
  await page.locator(`#tabStrip button[data-tab="${tab}"]`).click();
  await expect(page.locator('#usageView')).toBeHidden();
}

// The indexes, among every canvas under `selector`, of those visible and of those visible with ink.
export const canvasInk = (page: Page, selector: string) =>
  page.evaluate((selector) => {
    const inked = (c: HTMLCanvasElement) => {
      if (c.width === 0 || c.height === 0) return false;
      const data = c.getContext('2d')?.getImageData(0, 0, c.width, c.height).data;
      return !!data && data.some((v, i) => i % 4 === 3 && v > 0);
    };
    const canvases = [...document.querySelectorAll<HTMLCanvasElement>(`${selector} canvas`)];
    const visible = canvases.flatMap((c, i) => (c.getClientRects().length > 0 ? [i] : []));
    return { visible, inked: visible.filter((i) => inked(canvases[i])) };
  }, selector);

export async function visibleCanvasesInked(page: Page, selector: string) {
  const { visible, inked } = await canvasInk(page, selector);
  return inked.length === visible.length;
}

// A full single-repository read cut into the two desktop answers a staged load receives, the full read as
// the oracle: `stageOne` is what github_repository_fetch answers, each closing record with its legacy keys
// alone, the merged summary unread and no budget reset; `merged` is what github_repository_merged_fetch
// answers, the summary, the reset and one update per distinct closing record.
export const GITHUB_LEGACY_RECORD_KEYS = ['id', 'number', 'repository', 'mergedAt', 'review'];
export function githubRepositoryStages(read: any): { stageOne: any; merged: any } {
  const stageOne = structuredClone(read);
  stageOne.mergedPullRequests = { kind: 'notread' };
  stageOne.ciBudgetReset = null;
  const updates = new Map<string, unknown>();
  for (const issue of stageOne.issues) {
    const reviews = issue.closingPrs?.reviews ?? [];
    reviews.forEach((record: any, i: number) => {
      if (!updates.has(record.id)) updates.set(record.id, { id: record.id, reverts: record.reverts, revertsCapped: record.revertsCapped, ci: record.ci });
      reviews[i] = Object.fromEntries(GITHUB_LEGACY_RECORD_KEYS.map(key => [key, record[key]]));
    });
  }
  const merged = {
    repositories: [{ repositoryId: read.repository.id, mergedPullRequests: read.mergedPullRequests, ciBudgetReset: read.ciBudgetReset }],
    qualityLimits: [], updates: [...updates.values()],
  };
  return { stageOne, merged };
}

// What a Project load says while it reads, before the dashboard opens.
export const GITHUB_PROJECT_READING = 'Reading the Project’s cards and Status history. The dashboard opens when they are read; merged pull requests, pull request reviews, deployments and CI results follow, for the cards that show them.';

// A full Project read cut into the three desktop answers a staged load receives, the full read as the oracle:
// `core` is what github_project_fetch answers, each closing record with its legacy keys alone and none of the
// revert counts, CI permissions or budget reset; `merged` is what github_project_merged_fetch answers, the
// permissions and one update per distinct closing record, its CI verdict owed as `notread`; `ci` is what
// github_project_ci_fetch answers, the budget reset and the owed verdicts.
export function githubProjectStages(read: any): { core: any; merged: any; ci: any } {
  const core = structuredClone(read);
  for (const key of ['unreadableRevertRefs', 'revertRefsCapped', 'ciPermissions', 'ciBudgetReset']) delete core[key];
  const records = new Map<string, any>();
  for (const item of core.items) {
    for (const record of item.issue?.closingPrs?.reviews ?? []) {
      if (!records.has(record.id)) records.set(record.id, structuredClone(record));
      for (const key of ['reverts', 'revertsCapped', 'ci']) delete record[key];
    }
  }
  const distinct = [...records.values()];
  const merged = { projectId: read.projectId, ciPermissions: read.ciPermissions,
    updates: distinct.map(record => ({ id: record.id, reverts: record.reverts, revertsCapped: record.revertsCapped,
      ci: record.ci === null ? null : { kind: 'notread' } })) };
  const ci = { projectId: read.projectId, ciBudgetReset: read.ciBudgetReset,
    updates: distinct.filter(record => record.ci !== null).map(record => ({ id: record.id, ci: record.ci })) };
  return { core, merged, ci };
}
// The same three answers by the command each answers, for a stub that answers a command with its value. Such a
// stub refuses github_project_engineering_fetch `nothing-pending` itself, as Rust refuses a read nothing left pending.
export function githubProjectAnswers(read: any): Record<string, unknown> {
  const { core, merged, ci } = githubProjectStages(read);
  return { github_project_fetch: core, github_project_merged_fetch: merged, github_project_ci_fetch: ci };
}
// The same three answers as a stub script, each under `ok`; `hold` holds the core answer. The review and
// deployment read between them is refused `nothing-pending`, as Rust refuses a read nothing left pending.
export function githubProjectScript(read: any, hold = false) {
  const { core, merged, ci } = githubProjectStages(read);
  return { github_project_fetch: { ok: core, hold }, github_project_merged_fetch: { ok: merged },
    github_project_engineering_fetch: { err: { kind: 'nothing-pending' } }, github_project_ci_fetch: { ok: ci } };
}

// A restart is a new page in the same browser context: it shares the device's localStorage and IndexedDB with the
// page before it and starts with empty sessionStorage, as a new process does. Each page gets one init script,
// answering every command from a script: a list answers its entries in turn and repeats the last, an unscripted
// command answers null, `hold` keeps an answer pending until window.__release(cmd) settles it, and __emitJiraStatus
// sends a status on the Jira sign-in's status channel. __TAURI_CALLS__ records each command's name and
// __TAURI_ARGS__ each command with its arguments.
export type Step = { ok?: unknown; err?: unknown; hold?: boolean };
export type Script = Record<string, Step | Step[]>;

export function installScriptStub(page: Page, script: Script) {
  return page.addInitScript((script: Script) => {
    class FakeChannel { onmessage: ((m: unknown) => void) | null = null; }
    const w = window as any;
    w.__TAURI_CALLS__ = [];
    w.__TAURI_ARGS__ = [];
    const cursors: Record<string, number> = {};
    const held: { cmd: string; settle: (err?: unknown) => void }[] = [];
    let statusChannel: FakeChannel | null = null;
    w.__emitJiraStatus = (status: unknown) => statusChannel?.onmessage?.(status);
    w.__release = (cmd: string, err?: unknown) => {
      const i = held.findIndex(h => h.cmd === cmd);
      if (i >= 0) held.splice(i, 1)[0].settle(err);
    };
    w.__TAURI__ = { core: {
      Channel: FakeChannel,
      invoke: (cmd: string, args: any) => {
        w.__TAURI_CALLS__.push(cmd);
        w.__TAURI_ARGS__.push({ cmd, args });
        if (cmd === 'jira_session_status') statusChannel = args?.onStatus ?? null;
        const entry = script[cmd];
        if (entry === undefined) return Promise.resolve(null);
        const list = Array.isArray(entry) ? entry : [entry];
        const i = Math.min(cursors[cmd] || 0, list.length - 1);
        cursors[cmd] = i + 1;
        const step = list[i];
        return new Promise((resolve, reject) => {
          const settle = (err?: unknown) => {
            const failure = err !== undefined ? err : step.err;
            if (failure !== undefined) reject(failure); else resolve(structuredClone(step.ok));
          };
          if (step.hold) held.push({ cmd, settle });
          else setTimeout(() => settle(), 0);
        });
      },
    } };
  }, script);
}

// Close the page and start the app again on a new page that answers from `script`.
export async function restart(page: Page, script: Script): Promise<Page> {
  const context = page.context();
  await page.close();
  const next = await context.newPage();
  await installScriptStub(next, script);
  await next.goto(INDEX_HTML, { waitUntil: 'load' });
  return next;
}

// A fully read Project Snapshot blob turned into the one a save makes while the Project's merged pull requests
// are still reading: every closing record keeps its legacy keys alone, the Project drops its CI permissions,
// budget reset and two revert counts, and carries the merged-not-read marker.
export function githubProjectStoredCore<T extends { live: any }>(blob: T): T {
  const live = structuredClone(blob.live);
  const project = live.githubProject;
  delete project.ciPermissions;
  delete project.ciBudgetReset;
  delete project.history.unreadableRevertRefs;
  delete project.history.revertRefsCapped;
  project.mergedNotRead = true;
  for (const row of live.rawRows) {
    if (row.github.closingPrReviews) {
      row.github.closingPrReviews = row.github.closingPrReviews.map((record: any) =>
        Object.fromEntries(GITHUB_LEGACY_RECORD_KEYS.map(key => [key, record[key]])));
    }
  }
  return { ...blob, live };
}

// The ids of the visible buttons in a panel that carry a fill: a connect pane state offers exactly one.
// The pointer leaves first because a hovered `.btn-danger` fills; callers read it through expect.poll
// because `.btn` animates its background.
export async function filledButtonIds(page: Page, panelSelector: string): Promise<string[]> {
  await page.mouse.move(0, 0);
  return page.locator(panelSelector).evaluate((panel) =>
    Array.from(panel.querySelectorAll('button')).filter((button) =>
      button.checkVisibility() && getComputedStyle(button).backgroundColor !== 'rgba(0, 0, 0, 0)').map((button) => button.id));
}

// The desktop storefront's Connect a source card is fully usable where it sits: the connect row has
// nothing to scroll, no scroll container around the card is shorter than the card (a nested scroll
// or clip box would hide part of it), every visible control scrolls wholly into the viewport, and the card
// keeps its 640px width, so a page scrollbar cannot narrow it. Shared by the classic-scrollbar
// (connect-source-short-window.spec.ts) and overlay-scrollbar (connect-source-picker.spec.ts) specs.
export async function expectConnectCardReachable(page: Page): Promise<void> {
  await expect.poll(() => page.locator('#liveConnectStack').evaluate((el) => el.scrollHeight <= el.clientHeight),
    { message: 'the connect row has no overflow to scroll' }).toBe(true);
  const clipping = await page.locator('#connectSourceCard').evaluate((card) => {
    const cardHeight = card.getBoundingClientRect().height;
    const found: string[] = [];
    for (let el = card.parentElement; el; el = el.parentElement) {
      if (el === document.scrollingElement || el === document.documentElement || el === document.body) continue;
      const overflowY = getComputedStyle(el).overflowY;
      if (['auto', 'scroll', 'hidden', 'clip'].includes(overflowY) && el.clientHeight < cardHeight) {
        found.push(`${el.tagName}#${el.id}.${el.className} (${overflowY}, ${el.clientHeight}px < ${cardHeight}px)`);
      }
    }
    return found;
  });
  expect(clipping, 'scroll containers around the card shorter than the card').toEqual([]);
  const controls = page.locator('#connectSourceCard').locator('button, input, select, textarea, a[href]').filter({ visible: true });
  const count = await controls.count();
  expect(count, 'visible controls in the card').toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const control = controls.nth(i);
    await control.scrollIntoViewIfNeeded();
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  const width = await page.locator('#connectSourceCard').evaluate((el) => el.getBoundingClientRect().width);
  expect(width, 'the card keeps its 640px width beside the page scrollbar').toBe(640);
}

// The scroll pass runs as ONE in-page evaluate, not ~2 Playwright round-trips per
// canvas. The old per-canvas `scrollIntoViewIfNeeded({ timeout: 1500 })`
// swallowed its timeout, so under parallel-worker contention enough canvases could
// each burn 1.5s to consume the entire 30s test budget — the test then died
// wherever it stood, in whichever caller lost the CPU lottery, which is why the
// flake never repeated on the same spec twice.
// The rAF yield between scrolls is LOAD-BEARING: deferChartBuild's
// IntersectionObserver only delivers on a rendering update, so a synchronous
// scroll loop would return with every chart still unbuilt. The setTimeout is a
// liveness floor — if rAF is ever throttled, the loop must still progress rather
// than hang the evaluate (a hang would re-create the exact timeout it fixes).
// Scrolls to the canvas `canvasId`, or with null to every visible canvas in turn.
async function scrollCanvasesIntoView(page: Page, canvasId: string | null): Promise<void> {
  await page.evaluate(async (only) => {
    const targets = only !== null ? [document.getElementById(only)!] : Array.from(document.querySelectorAll('canvas')).filter((c) => {
      // Mirrors Playwright's isVisible(): a non-zero bounding box, and not
      // visibility:hidden. Bounding-box (not getClientRects().length) is the
      // faithful port — a 0x0 canvas still yields one client rect, so a
      // length check would scroll to canvases isVisible() rejects.
      // Off-tab panes are display:none — not deferred, so nothing to trigger.
      const r = c.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(c).visibility !== 'hidden';
    });
    for (const c of targets) {
      c.scrollIntoView({ block: 'center' });
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        requestAnimationFrame(() => requestAnimationFrame(done));
        setTimeout(done, 100);
      });
    }
  }, canvasId);
}

// In-viewport-first chart entrances (index.html deferChartBuild): a chart's
// FIRST build is held until its <canvas> nears the viewport, so the entrance
// plays where the user is looking and the off-screen build cost is skipped.
// Tests that read `state.charts.*` or a chart canvas without scrolling would
// otherwise see the chart unbuilt. buildAllCharts() reproduces a user scrolling
// the page: it brings every on-screen chart canvas into view (firing its
// observer), waits until no deferred builds remain pending, then returns to the
// top. Call it after the dashboard renders (and after any tab switch) and
// before asserting on chart objects. Canvases whose tab is inactive are skipped
// (they're display:none and not deferred — refresh() never builds off-tab).
//
// It scans the live DOM for canvases rather than a hardcoded id list, so a new
// chart can never be silently missed (the failure mode of a stale id list:
// buildAllCharts skips it, every assertion on it reads an unbuilt chart, and the
// suite goes red for a non-bug).
export async function buildAllCharts(page: Page): Promise<void> {
  await scrollCanvasesIntoView(page, null);
  // Wait until every deferred chart on the visible view has built — no per-chart
  // record still carries a pending observer (in-view scroll trigger) OR a queued
  // idle rebuild (state.chartRuntime[name] = { built, observer, idleRebuild }).
  // Without the idle-rebuild half a canvas whose scroll timed out above could stay
  // queued and its quiet build land MID-ASSERTION later, swapping state.charts
  // identity under a test. Only charts whose canvas is rendered (the scroll pass's
  // visibility check) are waited for: off-tab canvases are display:none and never
  // fire their observer. A timeout fails the test, naming the charts still pending.
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const records = Object.entries(state.chartRuntime) as [string, ChartRuntime][];
          return records
            .filter(([name, rt]) => {
              const entry = CHART_REGISTRY[name];
              const canvas = entry && document.getElementById(entry.canvasId);
              if (!canvas || !(rt.observer || rt.idleRebuild)) return false;
              const r = canvas.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && getComputedStyle(canvas).visibility !== 'hidden';
            })
            .map(([name]) => name);
        }),
      { timeout: 5000, message: 'buildAllCharts: deferred charts on the visible view never finished building' },
    )
    .toEqual([]);
  await page.evaluate(() => window.scrollTo(0, 0));
}

// buildAllCharts for the one chart a test reads, named by its CHART_REGISTRY key.
// Idle time may still build others.
export async function buildChart(page: Page, name: string): Promise<void> {
  const canvasId = await page.evaluate((n) => CHART_REGISTRY[n]?.canvasId, name);
  if (!canvasId) throw new Error(`buildChart: '${name}' is not a registered deferred chart`);
  // Waited for, not read once: a chart first built inside a closed fold stays 0x0 until Chart.js resizes it.
  await expect(page.locator(`#${canvasId}`), `buildChart: '${name}' canvas #${canvasId} is missing or not visible`).toBeVisible();
  await scrollCanvasesIntoView(page, canvasId);
  await expect
    .poll(
      () =>
        page.evaluate((n) => {
          const rt = state.chartRuntime[n] as ChartRuntime | undefined;
          return !!rt?.built && !rt.observer && !rt.idleRebuild;
        }, name),
      { timeout: 5000, message: `buildChart: '${name}' never finished building` },
    )
    .toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
}

// Kill CSS transitions so an appearance switch lands on its FINAL computed values
// synchronously. Reduced motion shrinks every transition to 0.01ms but they are still
// transitions, so a getComputedStyle the instant after a theme or palette switch can
// read the *from*-value before the first style tick advances it. Example: the
// accent-as-text colour transitions over 150ms (`.tab-strip button`, the kpi-label via
// --accent-text), and reading it early gave the dark brand blue #6c91c2 (~3.3:1 on
// white), the intermittent light-accent-text contrast flake under parallel suite load.
// Callers assert SETTLED values, so removing the motion changes nothing they read.
export async function disableTransitions(page: Page): Promise<void> {
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; }' });
}

// A state change starts transitions whose computed values hold the old value until the browser's next frame,
// even at reduced motion's near-zero duration. Resolves once none is running, so a single read sees the settled value.
export function settled(page: Page) {
  return page.waitForFunction(() => !document.getAnimations().some(a => a instanceof CSSTransition));
}

// Switch the app to the light theme. The appearance controls live in a header
// popover (app chrome, reachable from the empty state); open it if needed, click
// Light, and confirm <html data-theme="light"> settled before returning. Shared
// by every spec that asserts a light-mode invariant (axe-core, light-accent-text,
// breakdown-chip-contrast) — the toggle selectors live in one place now.
//
// Calls disableTransitions first so the switch lands on its final computed values.
export async function goLight(page: Page): Promise<void> {
  await disableTransitions(page);
  const btn = page.locator('#appearanceBtn');
  if (await btn.getAttribute('aria-expanded') !== 'true') await btn.click();
  await page.locator('#themeToggle button[data-theme-val="light"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
}

// Freeze the page's idle chart pre-build queue from the test side, before the page parses.
// schedulePrebuildSlice is the only caller of scheduler.postTask in the artifact, vendor libraries
// included, and Playwright's clock does not fake it, so wrapping it holds exactly that queue: while
// window.__testIdleHold.held is true each task waits in its queue for drainIdleQueue. A re-hold sets
// held back to true. A browser without postTask would build through requestIdleCallback and escape the
// hold, so the script throws there and __testIdleHold stays undefined for drainIdleQueue to fail on.
export async function holdIdlePrebuild(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const scheduler = (window as unknown as { scheduler?: { postTask?: (task: () => void, options?: unknown) => Promise<unknown> } }).scheduler;
    if (typeof scheduler?.postTask !== 'function') throw new Error('holdIdlePrebuild: scheduler.postTask is absent, so the hold cannot catch the idle queue');
    const hold = { held: true, queue: [] as (() => void)[] };
    (window as unknown as { __testIdleHold: typeof hold }).__testIdleHold = hold;
    const postTask = scheduler.postTask.bind(scheduler);
    scheduler.postTask = (task, options) => {
      if (!hold.held) return postTask(task, options);
      hold.queue.push(task);
      return new Promise(() => {});
    };
  });
}

// Shared by idle-prebuild.spec.ts and chart-lifecycle.spec.ts: load the
// full-TiS fixture with the idle pre-build queue frozen (holdIdlePrebuild),
// so Now-tab charts start in the deterministic "below the fold, deferred,
// nothing built" state.
export async function loadHeld(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 720 });
  await holdIdlePrebuild(page);
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles(FIXTURE_CSV);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

// Serve the repository's files on `origin`, a synthetic http origin the page can fetch from (file://
// refuses fetch). Every other http(s) request is aborted and navigator.sendBeacon records into
// window.__sentBeacons instead of sending, so a page served on the live host reaches neither
// production Worker. Call it before the spec's own routes: the route registered last wins.
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVED_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};
export async function serveRepoOverHttp(page: Page, origin: string): Promise<void> {
  await page.route(/^https?:\/\//, (route) => route.abort());
  await page.route(`${origin}/**`, async (route) => {
    const url = new URL(route.request().url());
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.join(REPO_ROOT, rel);
    if (!file.startsWith(REPO_ROOT) || !fs.existsSync(file)) {
      return route.fulfill({ status: 404, body: 'not found' });
    }
    return route.fulfill({
      status: 200,
      contentType: SERVED_TYPES[path.extname(file)] ?? 'application/octet-stream',
      body: fs.readFileSync(file),
    });
  });
  await page.addInitScript(() => {
    const sent: { url: string; body: unknown }[] = [];
    (window as unknown as { __sentBeacons: typeof sent }).__sentBeacons = sent;
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: (url: string, body: unknown) => { sent.push({ url, body }); return true; },
    });
  });
}

// Plain dashboard load: open the built artifact, upload the real fixture, wait
// for the dashboard to render. The shared loading convention for specs that just
// need the dashboard up (no forecast/idle-hold specifics).
export async function loadDashboard(page: Page, csv: string = FIXTURE_CSV): Promise<void> {
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles(csv);
  await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });
}

// The dashboard is already visible from the first dataset, so visibility cannot show that the asynchronous read has
// committed. The rows object is compared too, because the same file name may be loaded twice.
export async function uploadCsv(page: Page, file: string | { name: string; mimeType: string; buffer: Buffer }) {
  const prior = await page.evaluateHandle(() => state.rawRows);
  // Chromium fires no change event when the same file is set again, so clear the input first.
  await page.locator('#fileInput').setInputFiles([]);
  await page.locator('#fileInput').setInputFiles(file);
  await expect.poll(
    () => page.evaluate((rows) => (state.rawRows === rows ? 'still the previous dataset' : state.currentCsvName), prior),
    { timeout: 10_000 },
  ).toBe(typeof file === 'string' ? path.basename(file) : file.name);
}

// Every advisory except board-disclosure starts collapsed in the notification bell
// (startsInline in the ADVISORIES table). Expand advisory `id` inline through the same
// setNotifCollapsed(id, false) the bell panel's "Show" button makes, then re-render via
// refresh(). The reveal itself (panel close, scroll, focus, Back) is tested in
// notifications-tray. Throws when `id` is not active, so a spec cannot pass on a detector
// that no longer fires.
export async function expandAdvisory(page: Page, id: string): Promise<void> {
  await page.evaluate((advisoryId) => {
    const active: string[] = getActiveAdvisories().map((a: { id: string }) => a.id);
    if (!active.includes(advisoryId)) {
      throw new Error(`expandAdvisory: '${advisoryId}' is not active (active: ${active.join(', ') || 'none'})`);
    }
    setNotifCollapsed(advisoryId as AdvisoryId, false);
    refresh();
  }, id);
}

// Shared by idle-prebuild.spec.ts and chart-lifecycle.spec.ts: unfreeze and run
// the held idle slices until the queue drains — charts build via the
// registry-constructed rebuild on the idle path (runIdlePrebuildSlice).
export async function drainIdleQueue(page: Page): Promise<void> {
  await page.evaluate(() => {
    const hold = (window as unknown as { __testIdleHold: { held: boolean; queue: (() => void)[] } }).__testIdleHold;
    hold.held = false;
    hold.queue.splice(0).forEach((task) => task());
  });
  await expect
    .poll(() => page.evaluate(() => Object.values(state.chartRuntime).filter((rt) => rt!.idleRebuild).length), { timeout: 5_000 })
    .toBe(0);
}

// The serial-shared-page stanza, hand-rolled ~24× across the suite and already
// drifting in idiom (test.describe.serial vs configure({mode:'serial'}),
// let page:Page vs any). A read-only cluster shares ONE page + ONE load (serial +
// beforeAll) instead of a fresh load per test; factored here so the retry/close
// semantics live in ONE place.
//
// LATENT BUG this fixes everywhere at once: the hand-rolled copies do
// afterAll(() => page.close()) on a plain `let page`. If beforeAll throws BEFORE
// browser.newPage() resolves, page is undefined and afterAll's page.close()
// throws a TypeError that MASKS the real beforeAll failure. The null-guarded
// page?.close() below lets the true error surface.
//
// Tests read the page through the getter (page isn't assigned until beforeAll
// runs, so it can't be captured at describe-eval time):
//   sharedPageDescribe('cluster title', loadForecast, (getPage) => {
//     test('...', async () => { const page = getPage(); await page.click(...); });
//   });
export function sharedPageDescribe(
  title: string,
  load: (page: Page) => Promise<void>,
  body: (getPage: () => Page) => void,
): void {
  test.describe(title, () => {
    test.describe.configure({ mode: 'serial' });
    let page: Page | undefined;
    test.beforeAll(async ({ browser }: { browser: Browser }) => {
      page = await browser.newPage();
      await load(page);
    });
    test.afterAll(async () => {
      await page?.close();
    });
    body(() => {
      if (!page) throw new Error('sharedPageDescribe: page read before beforeAll completed');
      return page;
    });
  });
}

// Load a fixture (by default the real full-TiS one) and switch to the Forecast tab — the exact
// setup copied (as loadForecast / loadDashboard+gotoForecast) into the MC specs.
// One copy so a Forecast-tab activation change touches one place, not four.
export async function loadForecast(page: Page, csv: string = FIXTURE_CSV): Promise<void> {
  await page.goto(INDEX_HTML);
  await page.locator('#fileInput').setInputFiles(csv);
  await expect(page.locator('#fileStatus')).toContainText(path.basename(csv, '.csv'));
  await page.evaluate(() => {
    state.activeTab = 'forecast'; applyActiveTab(); refresh();
  });
  await page.locator('[data-tab-pane="forecast"]').waitFor({ state: 'visible' });
}

// Set the MC "when will N items be done" scope input and wait for the forecast
// to actually re-run for the new value. #mcItems is debounced leading+trailing
// on a 300ms window (src/script/11-rendering.js): the first change in a burst
// re-forecasts immediately, the rest coalesce into one trailing run 300ms later.
// On a fresh page every dispatch hit the immediate branch; on a SHARED page
// (serial cluster) back-to-back dispatches hit the trailing branch, so a test
// reading straight after the dispatch saw the PREVIOUS render. The hand-rolled
// fix was a flat waitForTimeout(350) BEFORE the dispatch to clear the window —
// coupled to the 300ms constant (raise the debounce past 350ms and the tests
// silently read stale) and ~1s of dead sleep per run. Instead: dispatch, then
// wait for the engine to run for the new value. window.__mcSimRuns
// (mcMemoizedSim's documented test seam, src/script/19a-mc-results.js)
// increments on every real engine run; a changed scope is a new memo key =
// guaranteed miss = one increment — instant on the leading branch, <=300ms on
// the trailing branch.
// PRECONDITION: value must DIFFER from the current scope (every current caller
// changes it: empty->20, 20->5, etc.). A same-value set is a memo hit with no
// engine run, so it would wait out the timeout — not a supported call.
export async function setMcItems(page: Page, value: string): Promise<void> {
  const before = await page.evaluate(() => (window as unknown as { __mcSimRuns?: number }).__mcSimRuns || 0);
  await page.evaluate((v) => {
    const inp = document.getElementById('mcItems') as HTMLInputElement;
    inp.value = v;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  await page.waitForFunction(
    (n) => ((window as unknown as { __mcSimRuns?: number }).__mcSimRuns || 0) > n,
    before,
    { timeout: 5000 },
  );
}

// The two distribution strips (lead-dist, cycle-dist) default into the
// hidden-tiles tray so the tab strip clears the fold at 1440x900. The specs that
// test those strips opt back in here through the real persistence path — the same
// 'flowDash.layout' record a user has after restoring them in Customise.
//
// It seeds EMPTY orders on purpose rather than copying DEFAULT_LAYOUT: applyLayout
// falls back to canonical build order for a missing order, so the saved order can
// never drift from the product's when a tile is added, and the shown order stays
// equal to canonical.
//
// Call it BEFORE page.goto: the loader reads localStorage during the first render.
// fold-budget.spec.ts owns the default (hidden) side, so both states stay pinned.
export async function restoreDistributionStrips(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem('flowDash.layout', JSON.stringify({
      version: 1, clusterOrder: [], tileOrder: {}, hidden: [],
    }));
  });
}

// A control draws the shared sprite icon `name`, hidden from assistive technology, and holds no text but
// `opts.text`. Read in one evaluate so a hidden host works; one record so a failure prints what was found.
export async function expectDrawnIcon(host: Locator, name: string,
  opts: { label?: string | RegExp; text?: string } = {}): Promise<void> {
  const found = await host.evaluate((el, id) => {
    const icons = [...el.querySelectorAll('svg.icon')];
    const symbol = document.querySelector(`svg.icon-sprite > #${id}`);
    return {
      icons: icons.length,
      ariaHidden: icons[0]?.getAttribute('aria-hidden') ?? null,
      children: [...(icons[0]?.children ?? [])].map(c => `${c.localName} ${c.getAttribute('href')}`),
      symbol: symbol ? { tag: symbol.localName, drawn: symbol.childElementCount > 0 } : null,
      text: (el.textContent ?? '').trim(),
    };
  }, `icon-${name}`);
  expect(found).toEqual({
    icons: 1, ariaHidden: 'true', children: [`use #icon-${name}`],
    symbol: { tag: 'symbol', drawn: true }, text: opts.text ?? '',
  });
  if (opts.label !== undefined) await expect(host).toHaveAttribute('aria-label', opts.label);
}

// The turn, in whole degrees, of the icon a control draws. Read from the computed matrix, so it does not
// depend on how a browser prints one.
export function iconTurn(host: Locator): Promise<number> {
  return host.locator('svg.icon').evaluate(el => {
    const m = new DOMMatrixReadOnly(getComputedStyle(el).transform);
    return Math.round(Math.atan2(m.b, m.a) * 180 / Math.PI);
  });
}

// Resolve tokens or keywords on a fresh span so tokens and the probe compare in one computed form. An undeclared
// token would silently compute to the inherited value, so it throws instead.
export function computed(page: Page, property: 'color' | 'opacity' | 'paddingTop' | 'borderTopLeftRadius' | 'boxShadow', values: string[]): Promise<string[]> {
  return page.evaluate(([property, values]) => values.map(value => {
    if (value.startsWith('--') && !getComputedStyle(document.documentElement).getPropertyValue(value).trim()) {
      throw new Error(`undeclared token: ${value}`);
    }
    const span = document.body.appendChild(document.createElement('span'));
    span.style[property] = value.startsWith('--') ? `var(${value})` : value;
    const out = getComputedStyle(span)[property];
    span.remove();
    return out;
  }), [property, values] as const);
}

// The WCAG 2.0 to 2.2 A and AA rule tags every axe scan in this suite runs.
export const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export type AxeFinding = { id: string; impact: string | null | undefined; nodes: { target: string; html: string }[] };

// One axe scan of the page, or of `include`, as two passes. axe ships label-content-name-mismatch
// (WCAG 2.5.3) as an experimental rule that no tag list enables, so a withTags pass alone never runs it.
export async function axeFindings(page: Page, include?: string): Promise<AxeFinding[]> {
  const passes: ((builder: AxeBuilder) => AxeBuilder)[] = [
    builder => builder.withTags(WCAG_TAGS),
    builder => builder.withRules(['label-content-name-mismatch']),
  ];
  const found: AxeFinding[] = [];
  for (const configure of passes) {
    const builder = configure(new AxeBuilder({ page }));
    const results = await (include ? builder.include(include) : builder).analyze();
    for (const violation of results.violations) {
      found.push({
        id: violation.id,
        impact: violation.impact,
        nodes: violation.nodes.map(node => ({ target: node.target.join(' '), html: node.html })),
      });
    }
  }
  return found;
}

// WCAG 2.5.3 for the form controls axe's label-content-name-mismatch skips (text inputs, selects, textareas):
// every rendered control that has an associated <label> and names itself with aria-label or aria-labelledby
// must carry each label's text in that name.
export async function labelInNameFindings(page: Page, root?: string): Promise<{ control: string; name: string; label: string }[]> {
  return page.evaluate(rootSelector => {
    const scope = rootSelector ? document.querySelector(rootSelector) : document;
    if (!scope) throw new Error(`labelInNameFindings: no element matches ${rootSelector}`);
    const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/:$/, '').trim();
    const offenders: { control: string; name: string; label: string }[] = [];
    for (const el of scope.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input:not([type="hidden"]), select, textarea')) {
      if (!el.getClientRects().length || !el.labels?.length) continue;
      const labelledby = el.getAttribute('aria-labelledby');
      const ariaLabel = el.getAttribute('aria-label');
      if (labelledby === null && ariaLabel === null) continue;
      const name = normalise(labelledby !== null
        ? labelledby.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' ')
        : ariaLabel!);
      for (const label of el.labels) {
        const copy = label.cloneNode(true) as HTMLElement;
        copy.querySelectorAll('input, select, textarea').forEach(control => control.remove());
        const text = normalise(copy.textContent ?? '');
        if (text && !name.includes(text)) {
          offenders.push({
            control: el.tagName.toLowerCase() + (el.id ? `#${el.id}` : '') + (el.className ? `.${String(el.className).trim().split(/\s+/).join('.')}` : ''),
            name,
            label: text,
          });
        }
      }
    }
    return offenders;
  }, root);
}

export type A11ySurface = {
  name: string;
  // The element the surface draws into: the axe scan of the open surface includes only this root.
  root: string;
  open(page: Page): Promise<void>;
  close(page: Page): Promise<void>;
};

const isOpen = (page: Page, root: string) => expect(page.locator(root)).toHaveClass(/\bopen\b/);
const isShut = (page: Page, root: string) => expect(page.locator(root)).not.toHaveClass(/\bopen\b/);

// A header popover reached from the Tools panel, closed by Escape.
function toolsPopover(name: string, root: string, button: string): A11ySurface {
  return {
    name, root,
    open: async page => { await openTools(page); await page.locator(button).click(); await isOpen(page, root); },
    close: async page => { await page.keyboard.press('Escape'); await isShut(page, root); },
  };
}

// Every view and drawer state a person can reach on a loaded dashboard, each opened through its real control
// (never `.open = true`) and closed by Escape or its own close control. Snapshots are a desktop-only control
// (stubDesktopRuntime), and the licence view fetches LICENSE, so the page is also served over http
// (serveRepoOverHttp).
export const A11Y_SURFACES: A11ySurface[] = [
  {
    name: 'Filters and settings', root: '#controlsCollapsible',
    open: async page => { await page.locator('#filtersToggle').click(); await isOpen(page, '#controlsCollapsible'); },
    close: async page => { await page.keyboard.press('Escape'); await isShut(page, '#controlsCollapsible'); },
  },
  {
    name: 'Tools', root: '#toolsPanel',
    open: openTools,
    close: async page => { await page.keyboard.press('Escape'); await isShut(page, '#toolsPanel'); },
  },
  toolsPopover('Snapshots', '#snapshotPanel', '#snapshotBtn'),
  toolsPopover('Export', '#exportPanel', '#exportBtn'),
  {
    name: 'Notes', root: '#notifPanel',
    open: async page => { await page.locator('#notifBell').click(); await isOpen(page, '#notifPanel'); },
    close: async page => { await page.keyboard.press('Escape'); await isShut(page, '#notifPanel'); },
  },
  {
    name: 'Appearance', root: '#appearancePanel',
    open: async page => { await page.locator('#appearanceBtn').click(); await isOpen(page, '#appearancePanel'); },
    close: async page => { await page.keyboard.press('Escape'); await isShut(page, '#appearancePanel'); },
  },
  toolsPopover('Analysis settings', '#tweaksPanel', '#tweaksBtn'),
  {
    name: 'Breakdown menu', root: '#breakdownMenuPanel',
    open: async page => {
      const menuButton = page.locator('#breakdownMenuBtn');
      if (!(await menuButton.isVisible())) await page.locator('#breakdownToggle button[data-bd="type"]').click();
      await menuButton.click();
      await expect(page.locator('#breakdownMenuPanel')).toHaveAttribute('aria-hidden', 'false');
    },
    close: async page => { await page.keyboard.press('Escape'); await expect(page.locator('#breakdownMenuPanel')).toHaveAttribute('aria-hidden', 'true'); },
  },
  {
    name: 'Chart date popover', root: '#chartDatePopover',
    open: async page => { await page.locator('.chart-date-btn:visible').first().click(); await expect(page.locator('#chartDatePopover')).toBeVisible(); },
    close: async page => { await page.keyboard.press('Escape'); await expect(page.locator('#chartDatePopover')).toBeHidden(); },
  },
  {
    name: 'Pinned info tip', root: '#tooltipPopover',
    open: async page => { await page.locator('#kpiRow .info-btn').first().click(); await expect(page.locator('#tooltipPopover')).toHaveClass(/\bpinned\b/); },
    close: async page => { await page.keyboard.press('Escape'); await expect(page.locator('#tooltipPopover')).not.toHaveClass(/\bpinned\b/); },
  },
  {
    name: 'Blocked items list', root: '#detailPanel',
    open: async page => { await page.locator('.kpi[data-tile-id="blocked"]').click(); await isOpen(page, '#detailPanel'); },
    close: async page => { await page.locator('#detailClose').click(); await isShut(page, '#detailPanel'); },
  },
  {
    name: 'Item detail', root: '#detailPanel',
    open: async page => {
      await page.locator('.kpi[data-tile-id="blocked"]').click();
      await isOpen(page, '#detailPanel');
      await page.locator('#detailPanel .blocked-item').first().click();
      // The "At a glance" fact rows (.detail-stat-row) are rendered by openItemDetail alone; the list panel has none.
      await expect(page.locator('#detailPanel .detail-stat-row').first()).toBeVisible();
    },
    close: async page => { await page.locator('#detailClose').click(); await isShut(page, '#detailPanel'); },
  },
  {
    name: 'Stage editor', root: '#stageEditorModal',
    open: async page => {
      await page.locator('#filtersToggle').click();
      await isOpen(page, '#controlsCollapsible');
      await page.locator('#editStagesBtn').click();
      await isOpen(page, '#stageEditorModal');
    },
    // The drawer the editor was opened from is still open behind it: the first Escape closes the modal, the second the drawer.
    close: async page => {
      await page.keyboard.press('Escape');
      await isShut(page, '#stageEditorModal');
      await page.keyboard.press('Escape');
      await isShut(page, '#controlsCollapsible');
    },
  },
  {
    name: 'Privacy modal', root: '#privacyModal',
    open: async page => { await page.locator('#privacyLink').click(); await isOpen(page, '#privacyModal'); },
    close: async page => { await page.keyboard.press('Escape'); await isShut(page, '#privacyModal'); },
  },
  {
    name: 'Licence view', root: '#licenseView',
    open: async page => {
      await page.locator('#privacyLink').click();
      await page.locator('#licenseLink').click();
      await expect(page.locator('#licenseView')).toBeVisible();
    },
    // The first Escape returns the modal to its terms, the second closes the modal.
    close: async page => {
      await page.keyboard.press('Escape');
      await expect(page.locator('#licenseView')).toBeHidden();
      await page.keyboard.press('Escape');
      await isShut(page, '#privacyModal');
    },
  },
  {
    name: 'Customise', root: '#customiseBar',
    open: async page => { await page.locator('#customiseBtn').click(); await expect(page.locator('body')).toHaveClass(/\bis-customising\b/); },
    close: async page => { await page.locator('#doneBtn').click(); await expect(page.locator('body')).not.toHaveClass(/\bis-customising\b/); },
  },
];
