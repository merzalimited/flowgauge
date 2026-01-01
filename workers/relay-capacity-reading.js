// Flowgauge relay capacity reading: a daily read of Cloudflare's invocation analytics for the Jira
// sign-in relay (flowgauge-oauth), mailed to the owner when a capacity trigger crosses, and
// every Monday as a weekly report.
//
// PRIVACY: the queries select only status, forward-attempt and count columns of
// events.workersInvocations, which holds no address, URL or header. Email Sending receives the
// recipient address from the REPORT_RECIPIENT secret for delivery; the report body holds only
// validated analytics aggregates (counts and minute stamps), never an address, URL, header
// or provider error text. Every failure text is fixed and nothing is logged.
//
// HONESTY: invocation analytics can be sampled. A refusal count reads zero only when every relay
// row in the window was unsampled; otherwise a zero reads "indeterminate (sampled)". A 429 is the
// relay's when the relay made no forward attempt (subrequests 0) and Atlassian's when it did; a
// forward attempt is not a receipt, so 502s after one are shown on their own line.
//
// SCHEDULE: one cron at 06:00 UTC. A Monday run reads the previous seven UTC days and always
// sends; any other run reads the previous UTC day and sends only on a crossing or a failure.
//
// DEPLOY (only after the owner's sign-off), from workers/ :
//   npx wrangler secret put REPORT_RECIPIENT -c wrangler.relay-capacity.toml
//   npx wrangler deploy -c wrangler.relay-capacity.toml

const SENDER = 'relay-capacity@flowgauge.app';
const DAY_MS = 86_400_000;
const MONDAY = 1;

// Each query reads [$start, $end). GROUP BY and ORDER BY repeat the expression because the
// Analytics SQL API refuses aliases there.
const RELAY_WINDOW = "scriptName = 'flowgauge-oauth' AND timestamp >= $start AND timestamp < $end";

export const RELAY_OUTCOMES_QUERY = `SELECT httpResponseStatus, subrequests, sum(sampleInterval) AS calls, count() AS rows
FROM events.workersInvocations
WHERE ${RELAY_WINDOW}
GROUP BY httpResponseStatus, subrequests`;

export const RELAY_BUSIEST_MINUTE_QUERY = `SELECT toStartOfMinute(timestamp) AS minute, sum(sampleInterval) AS calls, count() AS rows
FROM events.workersInvocations
WHERE ${RELAY_WINDOW}
GROUP BY toStartOfMinute(timestamp)
ORDER BY sum(sampleInterval) DESC
LIMIT 1`;

export const RELAY_REFUSED_MINUTES_QUERY = `SELECT toStartOfMinute(timestamp) AS minute, sumIf(sampleInterval, httpResponseStatus = 429 AND subrequests = 0) AS relay429s, sum(sampleInterval) AS calls, count() AS rows
FROM events.workersInvocations
WHERE ${RELAY_WINDOW}
GROUP BY toStartOfMinute(timestamp)
HAVING sumIf(sampleInterval, httpResponseStatus = 429 AND subrequests = 0) > 0`;

/** @typedef {'number' | 'minute'} FieldKind */

// Each query's selected fields and their kinds, in the order the queries run.
/** @type {Array<{ name: string, query: string, fields: Record<string, FieldKind> }>} */
const QUERIES = [
  { name: 'RELAY_OUTCOMES_QUERY', query: RELAY_OUTCOMES_QUERY, fields: { httpResponseStatus: 'number', subrequests: 'number', calls: 'number', rows: 'number' } },
  { name: 'RELAY_BUSIEST_MINUTE_QUERY', query: RELAY_BUSIEST_MINUTE_QUERY, fields: { minute: 'minute', calls: 'number', rows: 'number' } },
  { name: 'RELAY_REFUSED_MINUTES_QUERY', query: RELAY_REFUSED_MINUTES_QUERY, fields: { minute: 'minute', relay429s: 'number', calls: 'number', rows: 'number' } },
];

const MINUTE_STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/**
 * @typedef {{ calls: number, rows: number }} Weighted
 * @typedef {{ available: false, reason: string }} UnavailableReading
 * @typedef {{
 *   available: true,
 *   sampled: boolean,
 *   relayCalls: number,
 *   refusedByRelay: number,
 *   relay429s: number,
 *   atlassian429s: number,
 *   forwarded502s: number,
 *   busiestMinute: (Weighted & { minute: string }) | null,
 *   refusedMinutes: Array<Weighted & { minute: string, relay429s: number }>,
 * }} AvailableReading
 * @typedef {UnavailableReading | AvailableReading} Reading
 * @typedef {{ step: string, measured: string, condition?: string | ((reading: AvailableReading) => string | undefined), crossed: (reading: AvailableReading) => boolean }} Trigger
 * @typedef {{ start: string, end: string, weekly: boolean }} ReportWindow
 */

// Rows 1 to 4 of the capacity record's triggers table, word for word with backticks removed.
// Row 5 needs Atlassian's answer, which no reading can see.
/** @type {Trigger[]} */
const TRIGGERS = [
  {
    step: 'Find which cap refused',
    measured: 'Calls the relay refused itself, read as below',
    crossed: (r) => r.refusedByRelay > 0,
  },
  {
    step: "Raise the relay's cap to Atlassian from 60 to 300 a minute",
    measured: 'Busiest minute reaches 30 calls',
    crossed: (r) => (r.busiestMinute?.calls ?? 0) >= 30,
  },
  {
    step: 'Raise the per-address cap from 20 to 60 a minute',
    measured: 'A relay 429 in a minute whose worldwide count stayed under 60',
    condition: (r) => {
      const under = r.refusedMinutes.filter((m) => m.relay429s > 0 && m.calls < 60);
      return under.every((m) => m.calls !== m.rows)
        ? "the minute's worldwide count is an estimate from sampled rows, so the per-address cap is the likely cause, not a certain one."
        : undefined;
    },
    crossed: (r) => r.refusedMinutes.some((m) => m.relay429s > 0 && m.calls < 60),
  },
  {
    step: 'Build a worldwide counter',
    measured: 'Atlassian 429s appear',
    condition: 'build it only once Atlassian states a per-app limit; until then record the refusals.',
    crossed: (r) => r.atlassian429s > 0,
  },
];

// The UTC midnight-aligned window a run at `scheduledTime` reads, as ISO strings without milliseconds.
/** @param {number} scheduledTime @returns {ReportWindow} */
export function reportWindow(scheduledTime) {
  const end = Math.floor(scheduledTime / DAY_MS) * DAY_MS;
  const weekly = new Date(end).getUTCDay() === MONDAY;
  const iso = (/** @type {number} */ ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
  return { start: iso(end - (weekly ? 7 : 1) * DAY_MS), end: iso(end), weekly };
}

/** @param {unknown} value @param {FieldKind} kind */
function isValid(value, kind) {
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return typeof value === 'string' && MINUTE_STAMP.test(value);
}

// Copies only the selected fields, so no extra field a row carries can reach the report.
/** @param {unknown} result @param {Record<string, FieldKind>} fields @returns {Array<Record<string, any>> | null} */
function validRows(result, fields) {
  const data = /** @type {{ data?: unknown } | null | undefined} */ (result)?.data;
  if (!Array.isArray(data)) return null;
  const rows = [];
  for (const row of data) {
    if (typeof row !== 'object' || row === null) return null;
    /** @type {Record<string, any>} */
    const picked = {};
    for (const [field, kind] of Object.entries(fields)) {
      if (!isValid(row[field], kind)) return null;
      picked[field] = row[field];
    }
    if (picked.calls < picked.rows) return null;
    rows.push(picked);
  }
  return rows;
}

/** @param {Record<string, unknown>} rowsByQuery @returns {Reading} */
export function readingFromRows(rowsByQuery) {
  /** @type {Record<string, Array<Record<string, any>>>} */
  const valid = {};
  for (const { name, fields } of QUERIES) {
    const rows = validRows(rowsByQuery[name], fields);
    if (!rows) return { available: false, reason: `Query ${name} returned a malformed result.` };
    valid[name] = rows;
  }
  const outcomes = valid.RELAY_OUTCOMES_QUERY;
  /** @param {(row: Record<string, any>) => boolean} match */
  const callsWhere = (match) => outcomes.filter(match).reduce((sum, row) => sum + row.calls, 0);
  const [busiestMinute = null] = /** @type {Array<Weighted & { minute: string }>} */ (valid.RELAY_BUSIEST_MINUTE_QUERY);
  return {
    available: true,
    sampled: outcomes.some((row) => row.calls !== row.rows),
    relayCalls: callsWhere(() => true),
    refusedByRelay: callsWhere((row) => row.httpResponseStatus >= 400 && row.subrequests === 0),
    relay429s: callsWhere((row) => row.httpResponseStatus === 429 && row.subrequests === 0),
    atlassian429s: callsWhere((row) => row.httpResponseStatus === 429 && row.subrequests > 0),
    forwarded502s: callsWhere((row) => row.httpResponseStatus === 502 && row.subrequests > 0),
    busiestMinute,
    refusedMinutes: /** @type {AvailableReading['refusedMinutes']} */ (valid.RELAY_REFUSED_MINUTES_QUERY),
  };
}

/** @param {Reading} reading @returns {Trigger[]} */
export function crossedTriggers(reading) {
  return reading.available ? TRIGGERS.filter((trigger) => trigger.crossed(reading)) : [];
}

/** @param {number} n */
const count = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
/** @param {number} n */
const calls = (n) => `${count(n)} call${n === 1 ? '' : 's'}`;
/** @param {Trigger} trigger @param {AvailableReading} reading */
const condition = (trigger, reading) => (typeof trigger.condition === 'function' ? trigger.condition(reading) : trigger.condition);
/** @param {Weighted} w */
const estimated = (w) => (w.calls === w.rows ? '' : ' (estimated, sampled)');

// A refusal count from sampled rows is an estimate, and its zero says nothing.
/** @param {AvailableReading} reading @param {number} n */
function refusals(reading, n) {
  if (!reading.sampled) return count(n);
  return n === 0 ? 'indeterminate (sampled)' : `${count(n)} (estimated, sampled)`;
}

/** @param {Reading} reading @param {Trigger[]} triggers @param {ReportWindow} window @returns {{ subject: string, body: string }} */
export function composeReport(reading, triggers, window) {
  if (!reading.available) return { subject: 'Flowgauge relay capacity: reading unavailable', body: reading.reason };
  const period = window.weekly ? `week to ${window.end.slice(0, 10)}` : `day ${window.start.slice(0, 10)}`;
  const outcome = triggers.length === 0 ? 'no trigger crossed' : `${triggers.length} trigger${triggers.length === 1 ? '' : 's'} crossed`;
  const stamp = (/** @type {string} */ iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  const { busiestMinute: minute } = reading;
  const body = [
    `Window: ${stamp(window.start)} to ${stamp(window.end)}`,
    `Relay calls: ${count(reading.relayCalls)}${reading.sampled ? ' (estimated, sampled)' : ''}`,
    `Refused by the relay (no forward attempt): ${refusals(reading, reading.refusedByRelay)}`,
    `Relay 429s: ${refusals(reading, reading.relay429s)}`,
    `Atlassian 429s: ${refusals(reading, reading.atlassian429s)}`,
    `502s after a forward attempt: ${refusals(reading, reading.forwarded502s)}`,
    `Busiest minute: ${minute ? `${calls(minute.calls)} at ${minute.minute.slice(0, 16)} UTC${estimated(minute)}` : 'no relay calls'}`,
    ...(triggers.length === 0 ? ['No trigger crossed.'] : triggers.flatMap((t) => {
      const note = condition(t, reading);
      return [`Trigger crossed: ${t.measured}. Step: ${t.step}.`, ...(note ? [`Condition: ${note}`] : [])];
    })),
  ];
  return { subject: `Flowgauge relay capacity: ${period}, ${outcome}`, body: body.join('\n') };
}

export default {
  /**
   * @param {ScheduledController} controller
   * @param {{ ANALYTICS_SQL: AnalyticsSQLBinding, EMAIL: SendEmail, REPORT_RECIPIENT: string }} env
   */
  async scheduled(controller, env) {
    const window = reportWindow(controller.scheduledTime);
    /** @type {Record<string, unknown>} */
    const rowsByQuery = {};
    /** @type {Reading | null} */
    let refused = null;
    for (const { name, query } of QUERIES) {
      try {
        rowsByQuery[name] = await env.ANALYTICS_SQL.query({ query, params: { start: window.start, end: window.end } });
      } catch {
        // The provider's error is dropped unread: it may carry an identity.
        refused = { available: false, reason: `Query ${name} was refused.` };
        break;
      }
    }
    const reading = refused ?? readingFromRows(rowsByQuery);
    const triggers = crossedTriggers(reading);
    if (reading.available && !window.weekly && triggers.length === 0) return;
    const { subject, body } = composeReport(reading, triggers, window);
    try {
      await env.EMAIL.send({ from: SENDER, to: env.REPORT_RECIPIENT, subject, text: body });
    } catch {
      // Fixed text and no cause: the provider's error may name the recipient.
      throw new Error('relay capacity report send failed');
    }
  },
};
