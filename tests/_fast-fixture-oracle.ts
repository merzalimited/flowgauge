import fs from 'fs';
import path from 'path';

// Independent oracle for the fast-delivery fixtures (cycle-fast-units.spec.ts,
// lead-fast-units.spec.ts, aging-fast-units.spec.ts): durations straight from the CSV
// timestamps and a linear-interpolation percentile, never from the app's own functions.
export const FAST_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast.csv');
export const PINNED_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_pinned.csv');
export const AGING_CSV = path.resolve(__dirname, '..', 'fixtures', 'jira_transitions_fast_aging.csv');

function toMs(s: string): number {
  const [date, time] = s.split(' ');
  const [m, d, y] = date.split('/').map(Number);
  const [h, mi, sec] = time.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h, mi, sec);
}

// Cycle Time per item (leaving To Do to entering Done), in hours.
export function fixtureCycleHours(csv = FAST_CSV): Map<string, number> {
  const leftTodo = new Map<string, number>();
  const done = new Map<string, number>();
  const lines = fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1);
  for (const line of lines) {
    const cells = line.replace(/"[^"]*"/g, 'ids').split(',');
    const [key, when, from, to] = [cells[0], cells[6], cells[7], cells[9]];
    if (from === 'To Do') leftTodo.set(key, toMs(when));
    if (to === 'Done') done.set(key, toMs(when));
  }
  const hours = new Map<string, number>();
  for (const [key, end] of done) hours.set(key, (end - leftTodo.get(key)!) / 3_600_000);
  return hours;
}

// Lead Time per item from the same timestamps (created to entering Done), in days.
export function fixtureLeadDays(csv = FAST_CSV): Map<string, number> {
  const days = new Map<string, number>();
  for (const line of fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1)) {
    const cells = line.replace(/"[^"]*"/g, 'ids').split(',');
    if (cells[9] === 'Done') days.set(cells[0], (toMs(cells[6]) - toMs(cells[13])) / 86_400_000);
  }
  return days;
}

// Work-in-progress age per item still In Progress (leaving To Do to `nowUtcMs`, the CSV's
// wall-clock times read as UTC), in days.
export function fixtureWipAgeDays(csv: string, nowUtcMs: number): Map<string, number> {
  const started = new Map<string, number>();
  const done = new Set<string>();
  for (const line of fs.readFileSync(csv, 'utf8').trim().split('\n').slice(1)) {
    const cells = line.replace(/"[^"]*"/g, 'ids').split(',');
    if (cells[9] === 'In Progress') started.set(cells[0], toMs(cells[6]));
    if (cells[9] === 'Done') done.add(cells[0]);
  }
  const days = new Map<string, number>();
  for (const [key, start] of started) if (!done.has(key)) days.set(key, (nowUtcMs - start) / 86_400_000);
  return days;
}

// Wait Time per delivered item (last transition into Done): the time spent in any of
// `waitStatuses` before delivery, in hours. Columns are found by header name, and each
// M/D/YYYY H:MM:SS timestamp reads as local wall-clock time, as a Jira export means it.
export function fixtureWaitHours(csv: string, waitStatuses: string[]): Map<string, number> {
  const [header, ...lines] = fs.readFileSync(csv, 'utf8').trim().split('\n');
  const col = (name: string) => header.split(',').indexOf(name);
  const [keyAt, whenAt, toAt] = [col('Key'), col('Status Transition.date'), col('Status Transition.to')];
  const local = (s: string) => {
    const [date, time] = s.split(' ');
    const [m, d, y] = date.split('/').map(Number);
    const [h, mi, sec] = time.split(':').map(Number);
    return new Date(y, m - 1, d, h, mi, sec).getTime();
  };
  const moves = new Map<string, { at: number; to: string }[]>();
  for (const line of lines) {
    const cells = line.replace(/"[^"]*"/g, 'ids').split(',');
    if (!cells[whenAt]) continue;
    moves.set(cells[keyAt], [...(moves.get(cells[keyAt]) ?? []), { at: local(cells[whenAt]), to: cells[toAt] }]);
  }
  const hours = new Map<string, number>();
  for (const [key, list] of moves) {
    list.sort((a, b) => a.at - b.at);
    if (list[list.length - 1].to !== 'Done') continue;
    let waitMs = 0;
    for (let i = 1; i < list.length; i++) if (waitStatuses.includes(list[i - 1].to)) waitMs += list[i].at - list[i - 1].at;
    hours.set(key, waitMs / 3_600_000);
  }
  return hours;
}

export function percentileOf(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  return sorted[lo] + (sorted[Math.ceil(idx)] - sorted[lo]) * (idx - lo);
}
