import { test, expect } from '@playwright/test';
import * as relayCapacity from '../workers/relay-capacity-reading.js';

// The relay capacity reading's scheduled handler, run in Node with no browser: a stub
// ANALYTICS_SQL records every query the Worker sends and answers the three relay queries by their
// constant, a stub EMAIL records each message, and the run's scheduledTime is injected.
// Oracle: the plan's frozen windows, quiet week and message text, never the Worker's code.
// The Worker is imported statically, as tests/oauth-relay.spec.ts does: Playwright loads a dynamically
// imported .js Worker as CommonJS and rejects its exports.

const SENDER = 'relay-capacity@flowgauge.app';
const RECIPIENT = 'owner-sentinel@example.com';
const IP = '198.51.100.23';
const TOKEN = 'sentinel-refresh-token';
const QUERY_NAMES = ['RELAY_OUTCOMES_QUERY', 'RELAY_BUSIEST_MINUTE_QUERY', 'RELAY_REFUSED_MINUTES_QUERY'];
const ROW2 = "Trigger crossed: Busiest minute reaches 30 calls. Step: Raise the relay's cap to Atlassian from 60 to 300 a minute.";

type Answers = Record<string, () => Promise<unknown>>;

// The hand-worked quiet week of 30 November to 7 December 2026, keyed by query constant name.
const quietWeek = (): Answers => ({
  RELAY_OUTCOMES_QUERY: async () => ({ data: [{ httpResponseStatus: 200, subrequests: 1, calls: 120, rows: 120 }] }),
  RELAY_BUSIEST_MINUTE_QUERY: async () => ({ data: [{ minute: '2026-12-03 09:14:00', calls: 3, rows: 3 }] }),
  RELAY_REFUSED_MINUTES_QUERY: async () => ({ data: [] }),
});

// A quiet 7 December 2026, read by the Tuesday run.
const quietDay = (): Answers => ({
  RELAY_OUTCOMES_QUERY: async () => ({ data: [{ httpResponseStatus: 200, subrequests: 1, calls: 18, rows: 18 }] }),
  RELAY_BUSIEST_MINUTE_QUERY: async () => ({ data: [{ minute: '2026-12-07 09:14:00', calls: 2, rows: 2 }] }),
  RELAY_REFUSED_MINUTES_QUERY: async () => ({ data: [] }),
});

function mkEnv(mod: any, answers: Answers, send: (message: any) => Promise<unknown> = async () => ({ messageId: 'stub' })) {
  const queries: Array<{ name: string; params: unknown }> = [];
  const sent: any[] = [];
  const env = {
    ANALYTICS_SQL: {
      query: async ({ query, params }: { query: string; params?: unknown }) => {
        const name = QUERY_NAMES.find(n => mod[n] === query);
        queries.push({ name: name ?? 'UNRECOGNISED QUERY', params });
        if (!name) throw new Error('the stub was sent a query that is not one of the Worker\'s query constants');
        return answers[name]();
      },
    },
    EMAIL: { send: async (message: any) => { sent.push(message); return send(message); } },
    REPORT_RECIPIENT: RECIPIENT,
  };
  return { env, queries, sent };
}

const controller = (at: string) => ({ scheduledTime: Date.parse(at), cron: '0 6 * * *', noRetry() {} });

// Every query ran once, with the window's start and end as its parameters.
function expectQueriedFor(queries: Array<{ name: string; params: unknown }>, start: string, end: string) {
  expect(queries.map(q => q.name).sort()).toEqual([...QUERY_NAMES].sort());
  for (const q of queries) expect(q.params, q.name).toEqual({ start, end });
}

const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
const realConsole: Record<string, any> = {};
let consoleOutput: string[] = [];

test.beforeEach(() => {
  consoleOutput = [];
  for (const name of consoleMethods) {
    realConsole[name] = console[name];
    (console as any)[name] = (...args: unknown[]) => { consoleOutput.push(args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')); };
  }
});

test.afterEach(() => {
  for (const name of consoleMethods) (console as any)[name] = realConsole[name];
});

test.describe('relay capacity reading', () => {
  test('a Monday run sends the weekly report for the frozen window', async () => {
    const mod: any = relayCapacity;
    const { env, queries, sent } = mkEnv(mod, quietWeek());
    await mod.default.scheduled(controller('2026-12-07T06:00:00Z'), env);
    expectQueriedFor(queries, '2026-11-30T00:00:00Z', '2026-12-07T00:00:00Z');
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBe(SENDER);
    expect(sent[0].to).toBe(RECIPIENT);
    expect(sent[0].subject).toBe('Flowgauge relay capacity: week to 2026-12-07, no trigger crossed');
    expect(sent[0].text).toBe([
      'Window: 2026-11-30 00:00 UTC to 2026-12-07 00:00 UTC',
      'Relay calls: 120',
      'Refused by the relay (no forward attempt): 0',
      'Relay 429s: 0',
      'Atlassian 429s: 0',
      '502s after a forward attempt: 0',
      'Busiest minute: 3 calls at 2026-12-03 09:14 UTC',
      'No trigger crossed.',
    ].join('\n'));
  });

  test('a weekday run sends nothing when quiet and an alert naming the step when a trigger crossed', async () => {
    const mod: any = relayCapacity;
    const quiet = mkEnv(mod, quietDay());
    await mod.default.scheduled(controller('2026-12-08T06:00:00Z'), quiet.env);
    expectQueriedFor(quiet.queries, '2026-12-07T00:00:00Z', '2026-12-08T00:00:00Z');
    expect(quiet.sent).toHaveLength(0);

    const crossed = mkEnv(mod, {
      ...quietDay(),
      RELAY_BUSIEST_MINUTE_QUERY: async () => ({ data: [{ minute: '2026-12-07 09:14:00', calls: 30, rows: 30 }] }),
    });
    await mod.default.scheduled(controller('2026-12-08T06:00:00Z'), crossed.env);
    expect(crossed.sent).toHaveLength(1);
    expect(crossed.sent[0].from).toBe(SENDER);
    expect(crossed.sent[0].to).toBe(RECIPIENT);
    expect(String(crossed.sent[0].text).split('\n')).toContain(ROW2);
  });

  test('a failed send throws fixed text with no address or provider message', async () => {
    const mod: any = relayCapacity;
    const { env, sent } = mkEnv(mod, quietWeek(), async () => {
      throw new Error(`delivery to ${RECIPIENT} refused for token ${TOKEN}`);
    });
    const error: any = await mod.default.scheduled(controller('2026-12-07T06:00:00Z'), env).then(() => null, (e: unknown) => e);
    expect(sent).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('relay capacity report send failed');
    expect(error.cause).toBeUndefined();
    for (const sentinel of [RECIPIENT, TOKEN]) {
      expect(String(error.stack), 'the thrown error carries no recipient or provider text').not.toContain(sentinel);
      expect(consoleOutput.join('\n'), 'nothing written to the console carries them').not.toContain(sentinel);
    }
  });

  test('a refused query sends a reading-unavailable email naming the query', async () => {
    const mod: any = relayCapacity;
    const { env, sent } = mkEnv(mod, {
      ...quietDay(),
      RELAY_BUSIEST_MINUTE_QUERY: async () => { throw new Error(`query refused for ${IP} ${TOKEN}`); },
    });
    await Promise.allSettled([mod.default.scheduled(controller('2026-12-08T06:00:00Z'), env)]);
    expect(sent).toHaveLength(1);
    expect(sent[0].from).toBe(SENDER);
    expect(sent[0].to).toBe(RECIPIENT);
    expect(sent[0].subject).toBe('Flowgauge relay capacity: reading unavailable');
    expect(sent[0].text).toBe('Query RELAY_BUSIEST_MINUTE_QUERY was refused.');
    for (const sentinel of [IP, TOKEN]) expect(consoleOutput.join('\n')).not.toContain(sentinel);
  });
});
