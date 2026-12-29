import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as relayCapacity from '../../workers/relay-capacity-reading.js';

process.env.TZ = 'Europe/London';

// The relay capacity reading's scheduled handler, run in Node with no browser: a stub
// ANALYTICS_SQL records every query the Worker sends and answers the three relay queries by their
// constant, a stub EMAIL records each message, and the run's scheduledTime is injected.
// Oracle: the plan's frozen windows, quiet week and message text, never the Worker's code.

const SENDER = 'relay-capacity@flowgauge.app';
const RECIPIENT = 'owner-sentinel@example.com';
const IP = '198.51.100.23';
const TOKEN = 'sentinel-refresh-token';
const QUERY_NAMES = ['RELAY_OUTCOMES_QUERY', 'RELAY_BUSIEST_MINUTE_QUERY', 'RELAY_REFUSED_MINUTES_QUERY'];
const ROW2 = "Trigger crossed: Busiest minute reaches 30 calls. Step: Raise the relay's cap to Atlassian from 60 to 300 a minute.";

// The hand-worked quiet week of 30 November to 7 December 2026, keyed by query constant name.
const quietWeek = () => ({
  RELAY_OUTCOMES_QUERY: async () => ({ data: [{ httpResponseStatus: 200, subrequests: 1, calls: 120, rows: 120 }] }),
  RELAY_BUSIEST_MINUTE_QUERY: async () => ({ data: [{ minute: '2026-12-03 09:14:00', calls: 3, rows: 3 }] }),
  RELAY_REFUSED_MINUTES_QUERY: async () => ({ data: [] }),
});

// A quiet 7 December 2026, read by the Tuesday run.
const quietDay = () => ({
  RELAY_OUTCOMES_QUERY: async () => ({ data: [{ httpResponseStatus: 200, subrequests: 1, calls: 18, rows: 18 }] }),
  RELAY_BUSIEST_MINUTE_QUERY: async () => ({ data: [{ minute: '2026-12-07 09:14:00', calls: 2, rows: 2 }] }),
  RELAY_REFUSED_MINUTES_QUERY: async () => ({ data: [] }),
});

function mkEnv(mod, answers, send = async () => ({ messageId: 'stub' })) {
  const queries = [];
  const sent = [];
  const env = {
    ANALYTICS_SQL: {
      query: async ({ query, params }) => {
        const name = QUERY_NAMES.find(n => mod[n] === query);
        queries.push({ name: name ?? 'UNRECOGNISED QUERY', params });
        if (!name) throw new Error('the stub was sent a query that is not one of the Worker\'s query constants');
        return answers[name]();
      },
    },
    EMAIL: { send: async (message) => { sent.push(message); return send(message); } },
    REPORT_RECIPIENT: RECIPIENT,
  };
  return { env, queries, sent };
}

const controller = (at) => ({ scheduledTime: Date.parse(at), cron: '0 6 * * *', noRetry() {} });

// Every query ran once, with the window's start and end as its parameters.
function expectQueriedFor(queries, start, end) {
  assert.deepStrictEqual(queries.map(q => q.name).sort(), [...QUERY_NAMES].sort());
  for (const q of queries) assert.deepStrictEqual(q.params, { start, end }, q.name);
}

const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'];
const realConsole = {};
let consoleOutput = [];

beforeEach(() => {
  consoleOutput = [];
  for (const name of consoleMethods) {
    realConsole[name] = console[name];
    console[name] = (...args) => { consoleOutput.push(args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')); };
  }
});

afterEach(() => {
  for (const name of consoleMethods) console[name] = realConsole[name];
});

describe('relay capacity reading', () => {
  test('a Monday run sends the weekly report for the frozen window', async () => {
    const mod = relayCapacity;
    const { env, queries, sent } = mkEnv(mod, quietWeek());
    await mod.default.scheduled(controller('2026-12-07T06:00:00Z'), env);
    expectQueriedFor(queries, '2026-11-30T00:00:00Z', '2026-12-07T00:00:00Z');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].from, SENDER);
    assert.equal(sent[0].to, RECIPIENT);
    assert.equal(sent[0].subject, 'Flowgauge relay capacity: week to 2026-12-07, no trigger crossed');
    assert.equal(sent[0].text, [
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
    const mod = relayCapacity;
    const quiet = mkEnv(mod, quietDay());
    await mod.default.scheduled(controller('2026-12-08T06:00:00Z'), quiet.env);
    expectQueriedFor(quiet.queries, '2026-12-07T00:00:00Z', '2026-12-08T00:00:00Z');
    assert.equal(quiet.sent.length, 0);

    const crossed = mkEnv(mod, {
      ...quietDay(),
      RELAY_BUSIEST_MINUTE_QUERY: async () => ({ data: [{ minute: '2026-12-07 09:14:00', calls: 30, rows: 30 }] }),
    });
    await mod.default.scheduled(controller('2026-12-08T06:00:00Z'), crossed.env);
    assert.equal(crossed.sent.length, 1);
    assert.equal(crossed.sent[0].from, SENDER);
    assert.equal(crossed.sent[0].to, RECIPIENT);
    assert.ok(String(crossed.sent[0].text).split('\n').includes(ROW2));
  });

  test('a failed send throws fixed text with no address or provider message', async () => {
    const mod = relayCapacity;
    const { env, sent } = mkEnv(mod, quietWeek(), async () => {
      throw new Error(`delivery to ${RECIPIENT} refused for token ${TOKEN}`);
    });
    const error = await mod.default.scheduled(controller('2026-12-07T06:00:00Z'), env).then(() => null, (e) => e);
    assert.equal(sent.length, 1);
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'relay capacity report send failed');
    assert.equal(error.cause, undefined);
    for (const sentinel of [RECIPIENT, TOKEN]) {
      assert.ok(!String(error.stack).includes(sentinel), 'the thrown error carries no recipient or provider text');
      assert.ok(!consoleOutput.join('\n').includes(sentinel), 'nothing written to the console carries them');
    }
  });

  test('a refused query sends a reading-unavailable email naming the query', async () => {
    const mod = relayCapacity;
    const { env, sent } = mkEnv(mod, {
      ...quietDay(),
      RELAY_BUSIEST_MINUTE_QUERY: async () => { throw new Error(`query refused for ${IP} ${TOKEN}`); },
    });
    await Promise.allSettled([mod.default.scheduled(controller('2026-12-08T06:00:00Z'), env)]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].from, SENDER);
    assert.equal(sent[0].to, RECIPIENT);
    assert.equal(sent[0].subject, 'Flowgauge relay capacity: reading unavailable');
    assert.equal(sent[0].text, 'Query RELAY_BUSIEST_MINUTE_QUERY was refused.');
    for (const sentinel of [IP, TOKEN]) assert.ok(!consoleOutput.join('\n').includes(sentinel));
  });
});
