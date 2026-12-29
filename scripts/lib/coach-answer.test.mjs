import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPage, pageSource } from './page-source.mjs';

// Both files whole, in artifact order, so the converter runs the real escapeHtml.
const { aiAnswerHtml } = loadPage(pageSource(['00-safe-html', '07c-coach-ai', '20-helpers']), ['aiAnswerHtml']).page;

test('a coach answer escapes markup outside the formatting subset inside a heading, a list item and bold', () => {
  const answer = [
    '### <svg onload="x">',
    "- <b onclick='y'>item</b>",
    '**<a href="javascript:z">bold</a>** & [link](javascript:z)',
  ].join('\n');
  assert.equal(String(aiAnswerHtml(answer)),
    '<h4>&lt;svg onload=&quot;x&quot;&gt;</h4>' +
    '<ul><li>&lt;b onclick=&#39;y&#39;&gt;item&lt;/b&gt;</li></ul>' +
    '<p><strong>&lt;a href=&quot;javascript:z&quot;&gt;bold&lt;/a&gt;</strong> &amp; [link](javascript:z)</p>');
});

test('a coach answer draws a short heading, a bullet list and bold and leaves every other marker as written', () => {
  const answer = [
    'Here is my read of the board.',
    '### What stands out',
    'Two things matter **most** right now.',
    'The second line stays on its own line.',
    '',
    '- Aging work is **stuck** in review',
    '* Open work climbed',
    '  - A nested point becomes a sibling',
    '1. A numbered line stays as written',
    '2. So does the next one',
    '-5 days is a figure, not a list item',
    '#7 is an issue number, not a heading',
    '**an unclosed marker stays as written',
    '*single asterisks* and __underscores__ stay as written',
    '### This line is far too long to be a heading, so the coach window shows it exactly as the model wrote it',
  ].join('\n');
  assert.equal(String(aiAnswerHtml(answer)),
    '<p>Here is my read of the board.</p>' +
    '<h4>What stands out</h4>' +
    '<p>Two things matter <strong>most</strong> right now.<br>The second line stays on its own line.</p>' +
    '<ul><li>Aging work is <strong>stuck</strong> in review</li><li>Open work climbed</li><li>A nested point becomes a sibling</li></ul>' +
    '<p>1. A numbered line stays as written<br>2. So does the next one<br>-5 days is a figure, not a list item<br>' +
    '#7 is an issue number, not a heading<br>**an unclosed marker stays as written<br>' +
    '*single asterisks* and __underscores__ stay as written<br>' +
    '### This line is far too long to be a heading, so the coach window shows it exactly as the model wrote it</p>');
});
