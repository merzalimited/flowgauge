import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const readJson = (...segments) => JSON.parse(readFileSync(resolve('src-tauri', ...segments), 'utf8'));

test('main window configuration requests work-area fitting and centering without changing default or minimum sizes', () => {
  const conf = readJson('tauri.conf.json');
  const main = conf.app.windows.find((window) => window.label === 'main');
  assert.equal(main.width, 1440);
  assert.equal(main.height, 920);
  assert.equal(main.minWidth, 900);
  assert.equal(main.minHeight, 600);
  assert.equal(main.preventOverflow, true);
  assert.equal(main.center, true);
});
