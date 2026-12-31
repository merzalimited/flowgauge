#!/usr/bin/env node
// Generator for fixtures/demo_usage_summary.json: the hosted demo's sample AI usage, tied to the sample board.
//
// SYNTHETIC data (docs/FIXTURES.md): made-up Turns and pull requests for items of fixtures/jira_demo_showcase.csv,
// answered by the reference engine (tests/_usage-reference-engine.js) as `usage_summary` answers them. Deterministic:
// seeded PRNG, UTC, no clock read. Regenerate with
//   node fixtures/generate-demo-usage.mjs [out-file]
//
// Dates are stored in the sample CSV's own time frame, so the page can move them with the board by whole weeks:
//   days          `asOf`, and every `start`, `end`, `day` and by-day or by-week key    YYYY-MM-DD
//   milliseconds  every field named `...Ms` (`firstMs`, `lastMs` and the allowance's)  YYYY-MM-DDTHH:mm:ss.SSS
//   seconds       the entries of `resets`                                             YYYY-MM-DDTHH:mm:ss.SSS
//   ISO instants  every field named `...At` (`readAt`, `createdAt`, `mergedAt`, ...)   YYYY-MM-DDTHH:mm:ss.SSS
// The stamps carry no zone, as the CSV's do.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { usageReferenceEngineSource } from '../scripts/lib/page-source.mjs';
import { loadUploadedPage } from '../scripts/lib/uploaded-page.mjs';

process.env.TZ = 'UTC';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, 'fixtures', 'demo_usage_summary.json'));
process.chdir(ROOT); // the page's pieces load by paths from the repository root

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// The Turns are priced 29 weeks ahead of the CSV, where the models below have a price that holds across the whole
// period, and stored back in the CSV's frame.
const AHEAD = 29 * 7 * DAY;
const PERIOD_DAYS = 30;
const MERGED_PULL_REQUESTS = 40;
const OPEN_PULL_REQUESTS = 3;
const REPOSITORY = 'nova-sample/storefront';
const MODELS = { 'claude-code': 'claude-opus-5-5', codex: 'gpt-6.2-sol', antigravity: 'gemini-4-hydrogen-high' };
const CLAUDE_SUBAGENT_MODEL = 'claude-haiku-5-5';
// Claude Code on two pull requests in five, Codex on two, Antigravity on one.
const TOOL_CYCLE = ['claude-code', 'codex', 'claude-code', 'antigravity', 'codex'];

// --- seeded PRNG (mulberry32) ----------------------------------------------
let _s = 0x9e3779b9;
function rnd() {
  _s |= 0; _s = (_s + 0x6d2b79f5) | 0;
  let t = Math.imul(_s ^ (_s >>> 15), 1 | _s);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (low, high) => low + Math.floor(rnd() * (high - low));
const pick = (list) => list[Math.floor(rnd() * list.length)];

// --- the board, read through the page's own pieces --------------------------
const csv = readFileSync(path.join(ROOT, 'fixtures', 'jira_demo_showcase.csv'), 'utf8');
const newest = csv.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}/g).reduce((a, b) => (a > b ? a : b));
const asOf = newest.slice(0, 10);
const now = Date.parse(`${asOf}T12:00:00Z`);
const periodStart = Date.parse(`${asOf}T00:00:00Z`) - (PERIOD_DAYS - 1) * DAY;
const page = loadUploadedPage(csv, 'jira_demo_showcase.csv', { now });
const rows = page.state.rows;
const firstInProgress = (row) => row.transitions.find((transition) => transition.to === 'In Progress')?.at;
const workStart = (row) => Math.max(firstInProgress(row), periodStart);

// --- Turns and pull requests, in the CSV's frame ----------------------------
const turns = [];
function addTurn({ tool, at, branch, sessionId, startType }) {
  const claude = tool === 'claude-code';
  const subagent = claude && rnd() < 0.2;
  const outputTokens = between(800, 7000);
  turns.push({
    kind: 'turn', runtime: tool, turnId: `sample-turn-${turns.length + 1}`, sessionId, timestamp: new Date(at + AHEAD).toISOString(),
    model: subagent ? CLAUDE_SUBAGENT_MODEL : MODELS[tool], inputTokens: between(2000, 11000), outputTokens,
    outputRecorded: true, outputSource: 'transcript', cacheReadTokens: between(20000, 200000),
    // Codex and Antigravity logs report no cache write.
    cacheWrite5mTokens: claude ? between(2000, 8000) : null, cacheWrite1hTokens: claude ? 0 : null, cacheWriteTokens: null,
    thinkingTokens: tool === 'antigravity' ? null : Math.floor(outputTokens * 0.3),
    thread: subagent ? 'subagent' : 'main', agentType: subagent ? 'explorer' : null,
    workingDirectory: '/work/storefront', branch, repository: `github.com/${REPOSITORY}`, repositoryRule: 'remote', startType,
  });
}

// `count` Turns spread evenly from `start` to `end`, neither included, about eight to a session.
function addWork({ tool, branch, start, end, count }) {
  let startType;
  for (let i = 0; i < count; i++) {
    if (i % 8 === 0) startType = pick(['terminal', 'desktop-app', 'launcher']);
    addTurn({ tool, branch, startType, sessionId: `sample-${branch}-${Math.floor(i / 8) + 1}`, at: Math.round(start + (end - start) * (i + 0.5) / count) });
  }
}

const pullRequests = [];
function addPullRequest(row, { tool, createdAt, mergedAt, workEnd, count }) {
  const headRefName = `${row.key}-work`;
  const instant = (at) => (at === null ? null : new Date(at + AHEAD).toISOString());
  pullRequests.push({
    id: `PR_sample_${pullRequests.length + 1}`, number: 301 + pullRequests.length, title: `${row.key} ${row.summary}`,
    state: mergedAt === null ? 'OPEN' : 'MERGED', isDraft: false, createdAt: instant(createdAt), closedAt: instant(mergedAt), mergedAt: instant(mergedAt),
    headRefName, headRepository: { id: 'R_sample', nameWithOwner: REPOSITORY },
  });
  addWork({ tool, branch: headRefName, start: workStart(row), end: workEnd, count });
}

// Delivered in the period, with at least eight hours of it in progress there, spread evenly over completion order.
const delivered = page.getCompleted(rows)
  .filter((row) => page.getCompletionDate(row) <= now && page.getCompletionDate(row) - workStart(row) >= 8 * HOUR)
  .sort((a, b) => page.getCompletionDate(a) - page.getCompletionDate(b));
for (let i = 0; i < MERGED_PULL_REQUESTS; i++) {
  const row = delivered[Math.floor(i * delivered.length / MERGED_PULL_REQUESTS)];
  const mergedAt = page.getCompletionDate(row).getTime() - between(HOUR / 4, 2 * HOUR);
  const createdAt = Math.max(workStart(row), mergedAt - between(3 * HOUR, 96 * HOUR));
  addPullRequest(row, { tool: TOOL_CYCLE[i % TOOL_CYCLE.length], createdAt, mergedAt, workEnd: mergedAt, count: between(8, 40) });
}

// The items most recently started that are now in Code Review.
const inReview = rows.filter((row) => row.status === 'Code Review' && firstInProgress(row) <= now - DAY)
  .sort((a, b) => firstInProgress(b) - firstInProgress(a));
for (const [i, row] of inReview.slice(0, OPEN_PULL_REQUESTS).entries()) {
  const createdAt = Math.round(workStart(row) + (now - workStart(row)) * 0.6);
  addPullRequest(row, { tool: TOOL_CYCLE[i], createdAt, mergedAt: null, workEnd: now - HOUR, count: between(8, 20) });
}

// Work on the default branch every morning of the period, and on one branch with no pull request.
for (let day = 0; day < PERIOD_DAYS; day++) {
  const morning = periodStart + day * DAY + 9 * HOUR;
  addWork({ tool: TOOL_CYCLE[day % TOOL_CYCLE.length], branch: 'main', start: morning, end: morning + 2 * HOUR, count: 2 });
  // Each day's sessions are its own.
  for (const turn of turns.slice(-2)) turn.sessionId += `-${day + 1}`;
}
addWork({ tool: 'claude-code', branch: 'spike/search-ranking', start: periodStart + 6 * DAY, end: periodStart + 9 * DAY, count: 14 });

// Weekly allowance readings, one a day, resetting each Monday. Only Codex logs them.
const readings = [];
for (let day = 0; day < PERIOD_DAYS; day++) {
  const at = periodStart + day * DAY + 11 * HOUR;
  const sinceMonday = (new Date(at + AHEAD).getUTCDay() + 6) % 7;
  readings.push({
    kind: 'weeklyAllowance', runtime: 'codex', timestamp: new Date(at + AHEAD).toISOString(),
    usedPercent: 12 + 11 * sinceMonday + between(0, 9),
    resetsAtSeconds: (at + AHEAD - 11 * HOUR + (7 - sinceMonday) * DAY) / 1000,
  });
}

// --- the question, asked and answered as the page and `usage_summary` do ----
turns.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
const text = [{ kind: 'header', schema: 2, displayName: null }, ...turns, ...readings].map((line) => JSON.stringify(line)).join('\n');
const read = {
  repository: { id: 'R_sample', installationId: 1, nameWithOwner: REPOSITORY, isPrivate: false, isArchived: false, hasIssues: true },
  defaultBranch: 'main', readAt: new Date(now + AHEAD).toISOString(), pullRequests,
};
vm.runInContext(usageReferenceEngineSource(), page);
const engine = vm.runInContext('usageReferenceEngine()', page);
const all = vm.runInContext('USAGE_FILTER_ALL', page);
const extent = engine.extent(text);
const { query } = page.usageSummaryQuery({
  range: { preset: '30d', from: null }, runtime: all, repo: `github.com/${REPOSITORY}`, branch: all,
  compare: { mode: 'off', from: null, to: null }, costDay: null, session: null, workItemStartType: all,
}, extent, new Date(now + AHEAD), { workItems: null, pullRequests: read });
const summary = engine.wire(engine.summary(query, text), query, text);
// Calendar months do not survive a shift by whole weeks, and the demo offers no Month trend.
for (const answer of [summary, ...summary.toolSummaries.map(([, variant]) => variant)]) answer.figures.byMonth = [];

// --- back to the CSV's frame ------------------------------------------------
const stamp = (ms) => new Date(ms - AHEAD).toISOString().slice(0, 23);
function stored(value, field = '') {
  if (field === 'resets') return value.map((seconds) => stamp(seconds * 1000));
  if (field.endsWith('Ms') && value !== null) return stamp(value);
  if (field.endsWith('At') && value !== null) return stamp(Date.parse(value));
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return stamp(Date.parse(value)).slice(0, 10);
  if (Array.isArray(value)) return value.map((entry) => stored(entry));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, stored(entry, key)]));
}

const json = `${JSON.stringify({ schema: 1, asOf, ...stored({ extent, summary, pullRequests: read }) })}\n`;
writeFileSync(OUT, json);
console.log(`wrote ${OUT}: ${turns.length} Turns, ${pullRequests.length} pull requests, ${Buffer.byteLength(json)} bytes, as of ${asOf}`);
