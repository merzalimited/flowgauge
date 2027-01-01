import { test, expect, type Locator, type Page } from '@playwright/test';
import { axeFindings, goLight, installDesktopScript, labelInNameFindings, loadDashboard, CONSTANT_CSV, type DesktopStep } from './_helpers';

// THE COACH'S LOCAL SERVER FORM, DESKTOP ONLY. A model server on this computer is found on request and connected to,
// and a key goes only to the server it was typed for. Every desktop command is scripted, so no server is contacted;
// src-tauri/src/ai.rs gives the reply shapes: a model list is { models, omitted } and a failure is { kind }.

const OLLAMA = 'http://localhost:11434/v1';
const LM_STUDIO = 'http://localhost:1234/v1';
const NOTHING_LISTENING: DesktopStep = { err: { kind: 'network-error' } };

type Desktop = { release(which: number): void };
type Call = { cmd: string; args: unknown };

const provider = (page: Page) => page.locator('#coachAiProvider');
const endpoint = (page: Page) => page.locator('#coachAiEndpoint');
const findModels = (page: Page) => page.locator('#coachAiFindModels');
const foundModels = (page: Page) => page.locator('#coachAiFoundModels');
const model = (page: Page) => page.locator('#coachAiModel');
const keyToggle = (page: Page) => page.locator('#coachAiKeyToggle');
const key = (page: Page) => page.locator('#coachAiKey');
const connect = (page: Page) => page.locator('#coachAiConnect');

// Every coach command the page sent, in order.
const coachCalls = (page: Page) => page.evaluate(() =>
  (window as unknown as { __coachCalls: Call[] }).__coachCalls.filter((call) => call.cmd.startsWith('ai_')));
const argsOf = async (page: Page, cmd: string) => (await coachCalls(page)).filter((call) => call.cmd === cmd).map((call) => call.args);

// Settles the held answer at `index`, and returns once the page has handled it.
const release = (page: Page, index: number) => page.evaluate((index) => {
  (window as unknown as { __desktop: Desktop }).__desktop.release(index);
  return new Promise<void>((handled) => { setTimeout(handled, 0); });
}, index);

// What the window's two live regions say. Only one of them speaks at a time.
const announced = (page: Page) => page.locator('#coachAiStatus, #coachAiAlert').evaluateAll((regions) =>
  regions.map((region) => (region as HTMLElement).innerText.trim()).filter(Boolean));
const expectAnnounced = (page: Page, words: string[], message?: string) => expect.poll(() => announced(page), message).toEqual(words);

// How far a control reaches past the edge of the panel's own scroll region, in pixels.
const clippedBy = (control: Locator) => control.evaluate((element) => {
  const box = element.getBoundingClientRect();
  const region = element.closest('.coach-ai-scroll')!.getBoundingClientRect();
  return Math.max(region.top - box.top, box.bottom - region.bottom, region.left - box.left, box.right - region.right);
});

async function openCoach(page: Page, script: Record<string, DesktopStep | DesktopStep[]> = {}) {
  await installDesktopScript(page, script, { calls: '__coachCalls' });
  await loadDashboard(page, CONSTANT_CSV);
  await page.locator('#coachAiBubble').click();
  await expect(page.locator('#coachAiPanel')).toBeVisible();
}

async function openLocalForm(page: Page, script: Record<string, DesktopStep | DesktopStep[]>) {
  await openCoach(page, script);
  await provider(page).selectOption('local');
  await findModels(page).waitFor({ timeout: 2_000 });
}

test('choosing Local or a preset fills the address and contacts nothing', async ({ page }) => {
  // new behaviour
  await openCoach(page);
  await provider(page).selectOption('local');
  await expect(endpoint(page)).toHaveValue('http://localhost:11434/v1');

  const presets = page.getByRole('group', { name: 'Local server', exact: true });
  await presets.getByRole('button', { name: 'LM Studio', exact: true }).click();
  await expect(endpoint(page)).toHaveValue('http://localhost:1234/v1');
  await presets.getByRole('button', { name: 'Ollama', exact: true }).click();
  await expect(endpoint(page)).toHaveValue('http://localhost:11434/v1');

  await expect(key(page)).toBeHidden();
  // The status read on opening is recorded, so a model search or a connect would be too.
  expect((await coachCalls(page)).map((call) => call.cmd)).toEqual(['ai_session_status']);
});

test('Find models sends only the address, and the chosen model is what connects', async ({ page }) => {
  // new behaviour
  const quoted = `quote"name'end`;
  await openLocalForm(page, {
    ai_local_models: { ok: { models: ['qwen3:8b', 'bold<b>name</b>', quoted], omitted: false } },
    ai_connect: [NOTHING_LISTENING, { err: { kind: 'auth-failed' } }],
  });
  const expectList = () => expect(foundModels(page).locator('option')).toHaveText(['Choose a model', 'qwen3:8b', 'bold<b>name</b>', quoted]);

  await keyToggle(page).click();
  await key(page).fill('typed-before-finding');
  await findModels(page).click();
  await expectList();
  await expectAnnounced(page, ['Found 3 models at localhost:11434. Choose one.']);
  await expect(key(page)).toHaveValue('');
  expect(await argsOf(page, 'ai_local_models')).toEqual([{ endpoint: OLLAMA }]);

  await expect(foundModels(page).locator('option').nth(3)).toHaveAttribute('value', quoted);
  await foundModels(page).selectOption({ label: quoted });
  await expect(model(page)).toHaveValue(quoted);
  await foundModels(page).selectOption({ label: 'bold<b>name</b>' });
  await expect(model(page)).toHaveValue('bold<b>name</b>');
  await foundModels(page).selectOption({ label: 'qwen3:8b' });
  await expect(model(page)).toHaveValue('qwen3:8b');

  await foundModels(page).focus();
  await page.evaluate(() => refresh());
  await expectList();
  await expect(foundModels(page)).toBeFocused();

  await connect(page).click();
  await expectAnnounced(page, ['No answer from localhost:11434. Check that the server is running; a large model can also take longer than Flowgauge waits.']);
  expect(await argsOf(page, 'ai_connect')).toEqual([{ provider: 'local', endpoint: OLLAMA, model: 'qwen3:8b', key: '' }]);
  await expectList();
  await expect(connect(page)).toBeFocused();

  await model(page).fill('typed-name');
  await expect(foundModels(page).locator('option:checked')).toHaveText('Choose a model');

  const scrollToTop = () => page.locator('#coachAiPanel .coach-ai-scroll').evaluate((region) => { region.scrollTop = 0; });
  await page.setViewportSize({ width: 1280, height: 480 });
  if (await key(page).isHidden()) await keyToggle(page).click();
  await expect(key(page)).toBeVisible();
  await scrollToTop();
  await expect.poll(() => clippedBy(key(page)), 'the top of the form leaves the key field out of view').toBeGreaterThan(0);
  await keyToggle(page).click();
  await expect(key(page)).toBeHidden();

  // Pressed by keyboard with the form at its top, because a click would scroll the form first.
  await connect(page).evaluate((button) => button.focus({ preventScroll: true }));
  await scrollToTop();
  await page.keyboard.press('Enter');
  await expect(key(page)).toBeFocused();
  await expect(key(page)).toBeVisible();
  // A scroll position lands on a whole pixel, so an edge can miss by less than one.
  await expect.poll(() => clippedBy(key(page)), 'the focused key field lies inside the scroll region').toBeLessThan(1);
  expect((await argsOf(page, 'ai_connect'))[1]).toEqual({ provider: 'local', endpoint: OLLAMA, model: 'typed-name', key: '' });
});

test('Find models says what happened for each kind of answer', async ({ page }) => {
  // new behaviour
  const wantsKey = 'localhost:11434 wants an API key before it lists models, and Flowgauge never sends a key when it looks. Type the model name, then add the key below.';
  const noList = 'localhost:11434 did not return a model list. Check the base URL, which ends in /v1 for Ollama and LM Studio, or type the model name.';
  const notLocal = 'Local works only with a server on this computer: localhost, a 127.x address or [::1]. For any other server, choose OpenAI or Anthropic and type its base URL.';
  // No sentence follows itself, so each one is seen to arrive.
  const answers: { answer: DesktopStep; words: string; listed: string[] }[] = [
    { answer: { err: { kind: 'network-error' } }, listed: [],
      words: "No answer from localhost:11434. Check that Ollama or LM Studio's server is running, then find models again." },
    { answer: { err: { kind: 'auth-failed' } }, listed: [], words: wantsKey },
    { answer: { err: { kind: 'bad-json' } }, listed: [], words: noList },
    { answer: { err: { kind: 'endpoint-not-local' } }, listed: [], words: notLocal },
    { answer: { ok: { models: [], omitted: false } }, listed: [],
      words: 'localhost:11434 answered but offers no models. Load or download a model in the server, then find models again.' },
    { answer: { err: { kind: 'endpoint-malformed' } }, listed: [],
      words: 'That base URL is not an address Flowgauge can use. Type it in full, for example http://localhost:11434/v1.' },
    { answer: { ok: { models: ['first-model', 'second-model'], omitted: true } }, listed: ['first-model', 'second-model'],
      words: 'Found 2 models at localhost:11434. Some are not shown. Choose one, or type a model name with no spaces.' },
    { answer: { ok: { models: [], omitted: true } }, listed: [],
      words: 'localhost:11434 listed models, but none has a name Flowgauge can use.' },
    { answer: { ok: { models: ['only-model'], omitted: false } }, listed: ['only-model'],
      words: 'Found 1 model at localhost:11434. Choose one.' },
  ];
  await openLocalForm(page, { ai_local_models: answers.map(({ answer }) => answer) });
  await expect(key(page)).toBeHidden();
  for (const { answer, words, listed } of answers) {
    const name = JSON.stringify(answer);
    await findModels(page).click();
    await expectAnnounced(page, [words], name);
    await expect(foundModels(page).locator('option'), name).toHaveText(listed.length ? ['Choose a model', ...listed] : []);
    if (words === wantsKey) {
      await expect(key(page), name).toBeVisible();
      await expect(findModels(page), name).toBeFocused();
    }
  }
});

test('an answer to Find models keeps the focused control in view', async ({ page }) => {
  // new behaviour
  await openLocalForm(page, { ai_local_models: { ok: { models: ['first-model', 'second-model'], omitted: false }, hold: true } });
  await page.setViewportSize({ width: 1280, height: 480 });
  await findModels(page).focus();
  await page.keyboard.press('Enter');
  await expectAnnounced(page, ['Looking for models at localhost:11434…']);

  // Past the model name and the key toggle, by keyboard while the search is still running.
  for (let tab = 0; tab < 3; tab++) await page.keyboard.press('Tab');
  await expect(connect(page)).toBeFocused();
  await expect.poll(() => clippedBy(connect(page)), 'Connect lies inside the scroll region').toBeLessThan(1);

  await release(page, 0);
  await expect(foundModels(page).locator('option')).toHaveText(['Choose a model', 'first-model', 'second-model']);
  await expect(connect(page)).toBeFocused();
  await expect.poll(() => clippedBy(connect(page)), 'the focused Connect button stays inside the scroll region').toBeLessThan(1);
});

test('an answer for an address the reader has changed is ignored', async ({ page }) => {
  // new behaviour
  const held = (name: string): DesktopStep => ({ ok: { models: [name], omitted: false }, hold: true });
  await openLocalForm(page, { ai_local_models: [held('from-the-old-address'), held('from-before-the-switch'), held('on-time')] });
  const expectNothingFound = async () => {
    expect(await announced(page)).toEqual([]);
    await expect(foundModels(page)).toHaveCount(0);
  };

  await findModels(page).click();
  await expectAnnounced(page, ['Looking for models at localhost:11434…']);
  await endpoint(page).fill(LM_STUDIO);
  await release(page, 0);
  await expectNothingFound();

  await findModels(page).click();
  await expectAnnounced(page, ['Looking for models at localhost:1234…']);
  await provider(page).selectOption('openai');
  await release(page, 1);
  await expectNothingFound();
  await provider(page).selectOption('local');
  await expectNothingFound();

  // With nothing changed, the same held answer is shown.
  await findModels(page).click();
  await release(page, 2);
  await expect(foundModels(page).locator('option')).toHaveText(['Choose a model', 'on-time']);
  await expectAnnounced(page, ['Found 1 model at localhost:11434. Choose one.']);
});

test('a key is sent only to the server it was typed for', async ({ page }) => {
  // new behaviour
  await openCoach(page, { ai_connect: NOTHING_LISTENING });
  const typeLocalKey = async (text: string) => {
    if (await key(page).isHidden()) await keyToggle(page).click();
    await key(page).fill(text);
  };
  let connects = 0;
  const expectConnectSends = async (args: { provider: string; endpoint: string | null; key: string }) => {
    await model(page).fill('a-model');
    await connect(page).click();
    connects++;
    await expect.poll(async () => (await argsOf(page, 'ai_connect')).length).toBe(connects);
    const sent = (await argsOf(page, 'ai_connect'))[connects - 1];
    expect(sent).toMatchObject({ provider: args.provider, key: args.key });
    expect(sent).toEqual({ ...args, model: 'a-model' });
    await expect(connect(page)).toBeEnabled();
  };

  await provider(page).selectOption('openai');
  await key(page).fill('typed-for-openai');
  await provider(page).selectOption('local');
  await expectConnectSends({ provider: 'local', endpoint: OLLAMA, key: '' });

  await typeLocalKey('typed-for-local');
  // A connection error belongs to the provider it came from, so the switch into or out of Local drops it.
  await expectAnnounced(page, ['No answer from localhost:11434. Check that the server is running; a large model can also take longer than Flowgauge waits.']);
  await provider(page).selectOption('openai');
  await expectAnnounced(page, []);
  await expectConnectSends({ provider: 'openai', endpoint: null, key: '' });

  await expectAnnounced(page, ['Could not reach OpenAI. Check your connection, then try again.']);
  await provider(page).selectOption('local');
  await expectAnnounced(page, []);
  await expect(endpoint(page)).toHaveValue(OLLAMA);
  await typeLocalKey('typed-for-ollama');
  await page.locator('#coachAiPresetLmStudio').click();
  await expectConnectSends({ provider: 'local', endpoint: LM_STUDIO, key: '' });

  await typeLocalKey('typed-for-lm-studio');
  await endpoint(page).fill(OLLAMA);
  await expectConnectSends({ provider: 'local', endpoint: OLLAMA, key: '' });

  // With the server unchanged, the typed key is sent, so the empty keys above are not a key that is never read.
  await typeLocalKey('typed-for-this-server');
  await expectConnectSends({ provider: 'local', endpoint: OLLAMA, key: 'typed-for-this-server' });
});

test('a restored Local session names its server and discloses that it may pass data on', async ({ page }) => {
  // new behaviour
  await openCoach(page, {
    ai_session_status: { ok: { connected: true, provider: 'local', endpoint: OLLAMA, model: 'qwen3:8b', keyHint: '' } },
    ai_complete: { ok: { choices: [{ message: { role: 'assistant', content: 'Nothing stands out.' }, finish_reason: 'stop' }] } },
  });
  const panel = page.locator('#coachAiPanel');
  await expect(panel).toContainText('Connected to localhost:11434, no key.');
  await page.locator('#coachAiStart').click();
  const disclosure = panel.getByRole('group', { name: 'Before sending', exact: true });
  await expect(disclosure).toContainText('It goes to localhost:11434, a server on this computer, with no key. If that server passes requests on, as Ollama does for its cloud models, your data leaves this computer too.');
  await expect(disclosure).toContainText("the coach's explanation card for each finding, any guide the coach looks up, and each question you type.");
  await expect(disclosure).toContainText('and, when the coach looks up an item, its description from your export.');
  await expect(panel.getByRole('heading', { name: 'Ask the coach, through a local server', exact: true })).toBeVisible();
  expect(await argsOf(page, 'ai_complete')).toEqual([]);

  await page.locator('#coachAiSendConfirm').click();
  await expect(panel.getByRole('log')).toContainText('Nothing stands out.');
  const requests = await argsOf(page, 'ai_complete');
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ provider: 'local', body: { model: 'qwen3:8b' } });
  // The guide open beside the chat is on the page, and its text is not in the request.
  const openGuide = "Lead Time is the requester's wait from item creation to delivery: the full time on the calendar, nights and weekends included.";
  await page.locator('#tabStrip button[data-tab="coach"]').click();
  await expect(page.locator('#coachPane .coach-guide:not([hidden]) .coach-guide-summary')).toHaveText(openGuide);
  const sent = JSON.stringify(requests[0]);
  expect(sent).toContain('guide:lead-time');
  expect(sent).not.toContain(openGuide);
});

test('the Local form passes the automated accessibility scan in both themes and works by keyboard', async ({ page }) => {
  // new behaviour
  await openLocalForm(page, { ai_local_models: { ok: { models: ['first-model', 'second-model'], omitted: false }, hold: true } });
  const panel = page.locator('#coachAiPanel');
  const status = panel.getByRole('status');

  await findModels(page).focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('Looking for models at localhost:11434…');
  await expect(findModels(page)).toBeFocused();
  await expect(findModels(page)).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  expect(await argsOf(page, 'ai_local_models')).toEqual([{ endpoint: OLLAMA }]);
  await release(page, 0);
  await expect(status).toHaveText('Found 2 models at localhost:11434. Choose one.');
  await expect(findModels(page)).toBeFocused();

  await expect(keyToggle(page)).toHaveText('API key (optional)');
  await keyToggle(page).focus();
  await page.keyboard.press('Enter');
  await expect(key(page)).toBeVisible();

  const inTabOrder = [
    provider(page),
    panel.getByRole('group', { name: 'Local server', exact: true }).getByRole('button', { name: 'Ollama', exact: true }),
    panel.getByRole('group', { name: 'Local server', exact: true }).getByRole('button', { name: 'LM Studio', exact: true }),
    panel.getByRole('textbox', { name: 'Base URL', exact: true }),
    panel.getByRole('button', { name: 'Find models', exact: true }),
    panel.getByRole('combobox', { name: 'Available models', exact: true }),
    panel.getByRole('textbox', { name: 'Model', exact: true }),
    keyToggle(page),
    key(page),
    panel.getByRole('button', { name: 'Connect', exact: true }),
  ];
  await provider(page).focus();
  for (const [index, control] of inTabOrder.entries()) {
    if (index) await page.keyboard.press('Tab');
    await expect(control, `Tab stop ${index}`).toBeFocused();
    const box = (await control.boundingBox())!;
    expect(box.width, `width of Tab stop ${index}`).toBeGreaterThanOrEqual(24);
    expect(box.height, `height of Tab stop ${index}`).toBeGreaterThanOrEqual(24);
  }

  const expectNoFindings = async (theme: string) => {
    await expect(foundModels(page), theme).toBeVisible();
    await expect(key(page), theme).toBeVisible();
    expect(await axeFindings(page, '#coachAiPanel'), theme).toEqual([]);
    expect(await labelInNameFindings(page, '#coachAiPanel'), theme).toEqual([]);
  };
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'light');
  await expectNoFindings('dark');
  await goLight(page);
  // Closed again, so the popover covers none of the form.
  await page.locator('#appearanceBtn').click();
  await expect(page.locator('#appearancePanel')).not.toHaveClass(/\bopen\b/);
  await expectNoFindings('light');
});
