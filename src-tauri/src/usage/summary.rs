// The Usage view's figures, pull request partition and work item tallies for one selection, with
// its branches, paths, allowance days, compared periods, Cost trend day and opened session, read
// from the store and worked out as the reference engine in tests/_usage-reference-engine.js works
// them out from the usage file. Turns are summed in the order `write_usage_jsonl` writes them, so
// every floating-point sum is the reference engine's own.
// The page resolves the query's inputs: its local dates, the time zone's offsets and the work items'
// cohort, references and parent groups.

use std::borrow::Borrow;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::Hash;
use std::io;
use std::ptr;
use std::sync::LazyLock;

use regex::Regex;
use rusqlite::{params_from_iter, Connection, Row};
use serde::{Deserialize, Serialize, Serializer};

use super::database::{
    allowance_from, meta, store_error, turn_from, turn_record, turn_tokens, TURN_COLUMNS,
};
use super::failure::UsageFailure;
use super::prices::{price_turn, CalendarDate, TurnPrice, TurnTokens, UnpricedReason};
use super::store::USAGE_LINE_MAX_BYTES;
use super::view_readable::view_readable;
use super::{
    OutputSource, StartType, Thread, UsageRow, WeeklyAllowance, RUNTIME_ANTIGRAVITY,
    RUNTIME_CLAUDE_CODE, RUNTIME_CODEX,
};

const DAY_MS: i64 = 86_400_000;
const HOUR_MS: i64 = 3_600_000;
// The page shows no day-by-day breakdowns for a longer range (USAGE_MAX_DAYS).
const MAX_DAYS: i64 = 1830;
// A stored timestamp's own offset (at most 23:59) and the zone's (under 24 hours) put a Turn's
// local date at most two days from the date its timestamp text starts with.
const PREFILTER_DAYS: i64 = 2;
// Sorts after every timestamp whose year has four digits: ':' follows '9'.
const AFTER_YEAR_9999: &str = "999:";

// The breakdown work done on this thread, counted because no answer shows work that was discarded.
#[cfg(test)]
thread_local! {
    static DAY_TOOL_TURNS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static DISTRIBUTED_SESSIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

// A local calendar date as a count of days since 1970-01-01. A query date is `YYYY-MM-DD` and
// never before 1970; a Turn's local date can be 1969-12-31 in a zone west of UTC.
#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Hash)]
#[serde(try_from = "String")]
struct Day(i64);

impl TryFrom<String> for Day {
    type Error = &'static str;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        let bytes = text.as_bytes();
        let shaped = bytes.len() == 10
            && bytes.iter().enumerate().all(|(i, byte)| match i {
                4 | 7 => *byte == b'-',
                _ => byte.is_ascii_digit(),
            });
        if !shaped {
            return Err("a date is YYYY-MM-DD");
        }
        let (year, month, day) = (
            number(&bytes[0..4]),
            number(&bytes[5..7]),
            number(&bytes[8..10]),
        );
        let days = days_from_civil(year, month, day);
        if days < 0 {
            return Err("a date is never before 1970");
        }
        // A day its month does not have reads as another date.
        let date = calendar_date(days);
        if (
            i64::from(date.year),
            i64::from(date.month),
            i64::from(date.day),
        ) != (year, month, day)
        {
            return Err("a date names a day its month has");
        }
        Ok(Self(days))
    }
}

impl Serialize for Day {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&calendar_date(self.0))
    }
}

fn number<'a>(digits: impl IntoIterator<Item = &'a u8>) -> i64 {
    digits
        .into_iter()
        .fold(0, |number, digit| number * 10 + i64::from(digit - b'0'))
}

// Howard Hinnant's days_from_civil: the days from 1970-01-01 to a proleptic Gregorian date, with a
// day past its month's end counted on into the next month.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let year_of_era = year.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

// Howard Hinnant's civil_from_days, for a day in 1969 or later, whose year fits the price date.
fn calendar_date(days: i64) -> CalendarDate {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_from_march = (5 * day_of_year + 2) / 153;
    let month = if month_from_march < 10 {
        month_from_march + 3
    } else {
        month_from_march - 9
    };
    CalendarDate {
        year: (year_of_era + era * 400 + i64::from(month <= 2)) as u16,
        month: month as u8,
        day: (day_of_year - (153 * month_from_march + 2) / 5 + 1) as u8,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ZoneEntry {
    from_ms: u64,
    offset_ms: i64,
}

// The time zone's offset from each instant on, in ms; the last entry runs on indefinitely.
#[derive(Deserialize)]
#[serde(try_from = "Vec<ZoneEntry>")]
struct Zone(Vec<ZoneEntry>);

impl TryFrom<Vec<ZoneEntry>> for Zone {
    type Error = &'static str;

    fn try_from(entries: Vec<ZoneEntry>) -> Result<Self, Self::Error> {
        let from_the_epoch = entries.first().is_some_and(|entry| entry.from_ms == 0);
        let increasing = entries
            .windows(2)
            .all(|pair| pair[0].from_ms < pair[1].from_ms);
        let under_a_day = entries
            .iter()
            .all(|entry| entry.offset_ms.unsigned_abs() < DAY_MS.unsigned_abs());
        if from_the_epoch && increasing && under_a_day {
            Ok(Self(entries))
        } else {
            Err("a zone table starts at the epoch, increases and holds offsets under a day")
        }
    }
}

impl Zone {
    // The local time of an instant at or after the epoch, as ms since 1970-01-01T00:00 local.
    fn local_ms(&self, instant: i64) -> i64 {
        instant + self.offset_ms(i128::from(instant))
    }

    fn day(&self, instant: i64) -> i64 {
        self.local_ms(instant).div_euclid(DAY_MS)
    }

    // The local date of a pull request instant, which may lie past an `i64` local time.
    fn pull_request_day(&self, instant: u64) -> i128 {
        let instant = i128::from(instant);
        (instant + i128::from(self.offset_ms(instant))).div_euclid(i128::from(DAY_MS))
    }

    fn offset_ms(&self, instant: i128) -> i64 {
        let next = self
            .0
            .partition_point(|entry| i128::from(entry.from_ms) <= instant);
        self.0[next - 1].offset_ms
    }

    // Whether a local date is ever on the clock: a date whose whole span lies inside the local
    // times a rising offset skips never is, so the page's daily walk steps over it.
    fn occurs(&self, day: i64) -> bool {
        let span = (i128::from(day * DAY_MS), i128::from((day + 1) * DAY_MS));
        !self.0.windows(2).any(|pair| {
            let skipped_from = i128::from(pair[1].from_ms) + i128::from(pair[0].offset_ms);
            let skipped_to = i128::from(pair[1].from_ms) + i128::from(pair[1].offset_ms);
            skipped_from <= span.0 && span.1 <= skipped_to
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum DateRange {
    All,
    Between { from: Day, to: Day },
}

impl DateRange {
    // A Between range's first and last local dates.
    fn dates(&self) -> Option<(i64, i64)> {
        match self {
            Self::All => None,
            Self::Between { from, to } => Some((from.0, to.0)),
        }
    }

    // The timestamp text a stored instant on one of the range's local dates can start with, from
    // `from` up to, not including, `to`; All reads every instant.
    fn window(&self) -> Option<(String, String)> {
        match self {
            Self::All => None,
            Self::Between { from, to } => Some((
                calendar_date(from.0 - PREFILTER_DAYS).to_string(),
                text_before(to.0 + PREFILTER_DAYS + 1),
            )),
        }
    }
}

// Timestamp text that every stored instant dated before `day` sorts before.
fn text_before(day: i64) -> String {
    let date = calendar_date(day);
    if date.year > 9999 {
        AFTER_YEAR_9999.to_string()
    } else {
        date.to_string()
    }
}

// A repository or branch filter; Unattributed picks the Turns that record none.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Filter {
    All,
    Unattributed,
    Value { value: String },
}

impl Filter {
    fn admits(&self, recorded: Option<&str>) -> bool {
        match self {
            Self::All => true,
            Self::Unattributed => recorded.is_none(),
            Self::Value { value } => recorded == Some(value.as_str()),
        }
    }
}

// One Usage view selection, as the page resolves it. `baseline` and `comparison` are the periods
// the page compares the range with, `cost_day` the Cost trend day whose sessions it lists and
// `session` the session it opens; `session_limit` cuts the ranked sessions, null keeping every one.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageQuery {
    zone: Zone,
    range: DateRange,
    today: Day,
    runtime: Option<String>,
    repository: Filter,
    branch: Filter,
    comparison_cost: bool,
    baseline: Option<DateRange>,
    comparison: Option<DateRange>,
    cost_day: Option<Day>,
    session: Option<String>,
    session_limit: Option<u32>,
    pull_requests: Option<PullRequestQuery>,
    work_items: Option<WorkItemQuery>,
}

// The page's pull request read when it is of the repository filter's GitHub repository, else null.
#[derive(Deserialize)]
struct PullRequestQuery {
    read: Option<PullRequestRead>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullRequestRead {
    default_branch: Option<String>,
    pull_requests: Vec<PullRequest>,
}

// Where a pull request's head branch lives: the read's own repository, a fork, or unknown.
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Head {
    Same,
    Fork,
    Unavailable,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "UPPERCASE")]
enum PullRequestState {
    Open,
    Closed,
    Merged,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullRequest {
    id: String,
    number: u64,
    head_ref_name: String,
    head: Head,
    state: PullRequestState,
    merged_at_ms: Option<u64>,
    closed_at_ms: Option<u64>,
}

impl PullRequest {
    // The instant after which a Turn on its branch is no longer its work.
    fn cutoff(&self) -> Option<u64> {
        if self.state == PullRequestState::Merged {
            self.merged_at_ms
        } else {
            self.closed_at_ms
        }
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum WorkItemSource {
    Github,
    Jira,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkItem {
    key: String,
    delivered: bool,
    in_cohort: bool,
}

// A parent's children by item index; null when the group is ambiguous.
#[derive(Deserialize)]
struct ParentGroup {
    children: Option<Vec<usize>>,
}

// The page's loaded work items: each Turn reference's item, by index, after the last claimant
// won, and the lowercased repositories the Project's keys name.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkItemFields {
    source: WorkItemSource,
    start_type: Option<StartType>,
    items: Vec<WorkItem>,
    refs: Vec<(String, usize)>,
    parents: Vec<ParentGroup>,
    project_repositories: HashSet<String>,
}

#[derive(Deserialize)]
#[serde(try_from = "WorkItemFields")]
struct WorkItemQuery(WorkItemFields);

impl TryFrom<WorkItemFields> for WorkItemQuery {
    type Error = &'static str;

    fn try_from(fields: WorkItemFields) -> Result<Self, Self::Error> {
        let count = fields.items.len();
        let referenced = fields.refs.iter().map(|(_, item)| item);
        let children = fields
            .parents
            .iter()
            .flat_map(|group| group.children.iter().flatten());
        if referenced.chain(children).all(|item| *item < count) {
            Ok(Self(fields))
        } else {
            Err("a work item index names a loaded item")
        }
    }
}

fn admits_runtime(tool: Option<&str>, runtime: &str) -> bool {
    tool.is_none_or(|admitted| admitted == runtime)
}

impl UsageQuery {
    fn selects_location(&self, row: &UsageRow) -> bool {
        self.repository.admits(row.repository.as_deref())
            && self.branch.admits(row.branch.as_deref())
    }
}

// A read of the store's Turns in the order the page reads them, through the index that holds them.
enum Scan {
    // Turns whose timestamp text sorts from `from` up to, not including, `to`.
    Window { from: String, to: String },
    Every,
    Branch { repository: String, branch: String },
    Repository { repository: String },
}

impl Scan {
    fn sql(&self) -> String {
        let condition = match self {
            Self::Window { .. } => "WHERE timestamp >= ?1 AND timestamp < ?2 ",
            Self::Every => "",
            Self::Branch { .. } => "WHERE repository = ?1 AND branch = ?2 ",
            Self::Repository { .. } => "WHERE repository = ?1 ",
        };
        format!(
            "SELECT {} FROM turns {condition}ORDER BY timestamp, runtime, turn_id",
            TURN_COLUMNS.join(", ")
        )
    }

    fn values(&self) -> Vec<&str> {
        match self {
            Self::Window { from, to } => vec![from, to],
            Self::Every => vec![],
            Self::Branch { repository, branch } => vec![repository, branch],
            Self::Repository { repository } => vec![repository],
        }
    }
}

// A Turn as the page reads it, with its instant in ms since the epoch.
struct Turn {
    row: UsageRow,
    instant: i64,
}

// Every Turn the scan returns, each checked as the page reads it. One it cannot read refuses the
// whole summary; a Turn the scan does not return is never decoded.
fn read_turns(
    conn: &Connection,
    scan: &Scan,
    mut each: impl FnMut(Turn),
) -> Result<(), UsageFailure> {
    let mut statement = conn.prepare(&scan.sql()).map_err(store_error)?;
    let mut rows = statement
        .query(params_from_iter(scan.values()))
        .map_err(store_error)?;
    while let Some(row) = rows.next().map_err(store_error)? {
        each(decode(row)?);
    }
    Ok(())
}

fn decode(stored: &Row<'_>) -> Result<Turn, UsageFailure> {
    // `turn_record` reads any nonzero flag as recorded, so the stored value is checked first.
    let flag: Option<i64> = stored.get("output_recorded").map_err(store_error)?;
    if !matches!(flag, None | Some(0 | 1)) {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    let mut row = turn_from(turn_record(stored).map_err(store_error)?)?;
    if !view_readable(&row) || exported_length(&row) > USAGE_LINE_MAX_BYTES {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    let instant = instant_ms(&row.timestamp);
    if instant < 0 {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    // The page reads a blank repository, branch or agent type as unrecorded.
    for field in [&mut row.repository, &mut row.branch, &mut row.agent_type] {
        if field.as_deref().is_some_and(blank) {
            *field = None;
        }
    }
    Ok(Turn { row, instant })
}

// The byte length of the line the export writes for a Turn, newline excluded, which the page
// refuses past USAGE_LINE_MAX_BYTES.
fn exported_length(row: &UsageRow) -> usize {
    struct Counter(usize);

    impl io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    let mut counter = Counter(0);
    // The export serialises the same row, and serialising it cannot fail.
    serde_json::to_writer(&mut counter, row).expect("a usage line serialises");
    counter.0
}

// Whether JavaScript's `trim()` leaves nothing of the text. Rust's `trim` differs on U+0085 and
// U+FEFF, so the page's set is spelled out.
fn blank(text: &str) -> bool {
    text.chars().all(|character| {
        matches!(
            character,
            '\u{9}'..='\u{d}'
                | ' '
                | '\u{a0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
        )
    })
}

// The instant a timestamp `is_rfc3339_date_time` accepts names, in ms since the epoch, with the
// fraction cut to milliseconds as V8's Date.parse cuts it.
fn instant_ms(timestamp: &str) -> i64 {
    let bytes = timestamp.as_bytes();
    let (fraction, zone) = match bytes[19..].strip_prefix(b".") {
        Some(rest) => rest.split_at(rest.iter().take_while(|b| b.is_ascii_digit()).count()),
        None => (&[][..], &bytes[19..]),
    };
    let millis = number(fraction.iter().chain(b"000").take(3));
    let offset = match *zone {
        [sign, h0, h1, b':', m0, m1] => {
            let offset = number(&[h0, h1]) * HOUR_MS + number(&[m0, m1]) * 60_000;
            if sign == b'-' {
                -offset
            } else {
                offset
            }
        }
        // `Z`
        _ => 0,
    };
    days_from_civil(
        number(&bytes[0..4]),
        number(&bytes[5..7]),
        number(&bytes[8..10]),
    ) * DAY_MS
        + number(&bytes[11..13]) * HOUR_MS
        + number(&bytes[14..16]) * 60_000
        + number(&bytes[17..19]) * 1000
        + millis
        - offset
}

static JOB_BRANCH: LazyLock<Regex> = LazyLock::new(|| pattern(r"^job/([1-9][0-9]{0,8})$"));
static JOB_FOLDERS: LazyLock<[Regex; 2]> = LazyLock::new(|| {
    [
        pattern(r"(?:^|/)job-([1-9][0-9]{0,8})$"),
        pattern(r"/jobs/([1-9][0-9]{0,8})$"),
    ]
});
// The page's key pattern ends in a lookahead the regex crate lacks, so `JIRA_KEY` finds a key and
// `LETTER_OR_NUMBER` refuses one a letter or number follows. Within a key only its hyphen is neither,
// and a digit follows that, so no key starts inside a refused one.
static JIRA_KEY: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?:^|[^\p{L}\p{N}])([A-Z][A-Z0-9]+-[1-9][0-9]*)"));
static LETTER_OR_NUMBER: LazyLock<Regex> = LazyLock::new(|| pattern(r"^[\p{L}\p{N}]"));

fn pattern(source: &str) -> Regex {
    Regex::new(source).expect("the pattern is valid")
}

// The work item a Turn names, as `usageNamedWorkItemRef` finds it: a recorded Codex decision, else
// a job branch or job folder in its repository, else the one Jira key its branch holds.
fn named_work_item(row: &UsageRow) -> Option<String> {
    work_item_ref(row).or_else(|| jira_work_item_ref(row))
}

fn work_item_ref(row: &UsageRow) -> Option<String> {
    if let Some(decision) = &row.codex_work_item {
        let decision = decision.as_str();
        return (decision != "unattributed" && !decision.starts_with("jira:"))
            .then(|| decision.to_string());
    }
    let repository = row.repository.as_deref()?;
    let job = JOB_BRANCH
        .captures(row.branch.as_deref().unwrap_or_default())
        .or_else(|| {
            // An Antigravity row has only its branch.
            (row.runtime != RUNTIME_ANTIGRAVITY)
                .then(|| {
                    JOB_FOLDERS
                        .iter()
                        .find_map(|folder| folder.captures(&row.working_directory))
                })
                .flatten()
        })?;
    let (_, [number]) = job.extract();
    Some(format!("{}#{number}", repository.to_lowercase()))
}

fn jira_work_item_ref(row: &UsageRow) -> Option<String> {
    match &row.codex_work_item {
        Some(decision) => decision.as_str().strip_prefix("jira:").map(str::to_string),
        None => {
            let branch = row.branch.as_deref()?;
            let mut keys = JIRA_KEY.captures_iter(branch).filter_map(|captures| {
                let end = captures.get_match().end();
                let (_, [key]) = captures.extract();
                (!LETTER_OR_NUMBER.is_match(&branch[end..])).then_some(key)
            });
            let first = keys.next()?;
            keys.all(|key| key == first).then(|| first.to_string())
        }
    }
}

// Groups in the order their first Turn arrived, as a JavaScript Map keeps them.
struct Groups<K, V = Tally> {
    entries: Vec<(K, V)>,
    positions: HashMap<K, usize>,
}

impl<K, V> Default for Groups<K, V> {
    fn default() -> Self {
        Self {
            entries: Vec::new(),
            positions: HashMap::new(),
        }
    }
}

impl<K: Clone + Eq + Hash, V> Groups<K, V> {
    fn entry_or(&mut self, key: K, start: impl FnOnce() -> V) -> &mut V {
        let entries = &mut self.entries;
        let position = *self.positions.entry(key.clone()).or_insert_with(|| {
            entries.push((key, start()));
            entries.len() - 1
        });
        &mut self.entries[position].1
    }

    fn entry(&mut self, key: K) -> &mut V
    where
        V: Default,
    {
        self.entry_or(key, V::default)
    }

    fn get<Q: Eq + Hash + ?Sized>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
    {
        self.positions
            .get(key)
            .map(|&position| &self.entries[position].1)
    }
}

impl<K: Serialize, V: Serialize> Serialize for Groups<K, V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.entries.serialize(serializer)
    }
}

// Groups answered as their values alone, as the page lists a Map's values.
fn values<K, V: Serialize, S: Serializer>(
    groups: &Groups<K, V>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.collect_seq(groups.entries.iter().map(|(_, value)| value))
}

// A sum of priced Turns' dollars: whole billionths of a dollar while each Turn has an exact amount, with any Turn
// that has none added as its dollars apart. Answered in dollars, converted once from the whole sum.
#[derive(Clone, Copy, Default)]
struct Cost {
    nanodollars: u128,
    approximate: Option<f64>,
}

impl Cost {
    fn add(&mut self, exact: Option<u128>, dollars: f64) {
        match exact {
            Some(amount) => self.nanodollars += amount,
            None => self.approximate = Some(self.approximate.unwrap_or(0.0) + dollars),
        }
    }

    // The exact part is the decimal value of the nanodollars, parsed once so it is correctly rounded: a cast to f64
    // and a division by 1e9 would round twice above 2^53 nanodollars.
    fn dollars(self) -> f64 {
        let exact: f64 = format!(
            "{}.{:09}",
            self.nanodollars / 1_000_000_000,
            self.nanodollars % 1_000_000_000
        )
        .parse()
        .expect("a decimal of digits parses as f64");
        self.approximate
            .map_or(exact, |approximate| exact + approximate)
    }

    // The whole sum in billionths of a dollar, while every Turn added had an exact amount.
    fn exact(self) -> Option<u128> {
        self.approximate.is_none().then_some(self.nanodollars)
    }
}

impl Serialize for Cost {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.dollars().serialize(serializer)
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct CostByClass {
    input: Cost,
    cache_read: Cost,
    cache_write: Cost,
    output: Cost,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    input: f64,
    cache_read: f64,
    cache_write_5m: f64,
    cache_write_1h: f64,
    cache_write: f64,
    output: f64,
    thinking: f64,
}

impl Tokens {
    // The cache hit ratio's prompt: input plus every cache read and write.
    fn prompt(&self) -> f64 {
        self.input + self.cache_read + self.cache_write_5m + self.cache_write_1h
    }

    fn processed(&self) -> f64 {
        self.prompt() + self.cache_write + self.output
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "kebab-case")]
struct UnpricedReasons {
    unknown_model: u64,
    before_first_epoch: u64,
    before_first_mapping: u64,
    cache_write_ttl_unknown: u64,
    unknown_runtime: u64,
    long_context_unknown: u64,
}

#[derive(Default, Serialize)]
struct Unpriced {
    count: u64,
    reasons: UnpricedReasons,
}

// The page's `usageTally`; a set is answered as its size.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tally {
    turns: u64,
    cost: Cost,
    cost_by_class: CostByClass,
    tokens: Tokens,
    thinking_reported: u64,
    unreported_cache: u64,
    charges_unlogged: u64,
    long_context: u64,
    cache_write_unreported: u64,
    codex_cache_write_unreported: u64,
    antigravity_cache_write_unreported: u64,
    output_unrecorded: u64,
    output_recovered: u64,
    output_unchecked: u64,
    unpriced: Unpriced,
    #[serde(serialize_with = "size")]
    sessions: HashSet<String>,
    #[serde(serialize_with = "size")]
    working_directories: HashSet<String>,
}

fn size<S: Serializer>(set: &HashSet<String>, serializer: S) -> Result<S::Ok, S::Error> {
    set.len().serialize(serializer)
}

// A Turn in the selection with the counts and price the page gives it.
struct Fact<'a> {
    row: &'a UsageRow,
    tokens: TurnTokens,
    price: TurnPrice,
}

impl<'a> Fact<'a> {
    fn on(row: &'a UsageRow, date: CalendarDate) -> Self {
        let tokens = turn_tokens(row);
        let price = price_turn(&row.runtime, &row.model, date, &tokens);
        Self { row, tokens, price }
    }
}

// Codex output is always recorded, so only a Claude Code Turn read before the check is in doubt.
fn output_unchecked(row: &UsageRow) -> bool {
    row.output_recorded.is_none() && row.runtime == RUNTIME_CLAUDE_CODE
}

impl Tally {
    // `usageAllUnpriced`: the tally has Turns and none of them has a price.
    fn all_unpriced(&self) -> bool {
        self.turns != 0 && self.unpriced.count == self.turns
    }

    // `usageLowerBoundReasons` is not empty: the tally's cost is short of the full figure.
    fn lower_bound(&self) -> bool {
        self.output_unrecorded != 0
            || self.unreported_cache != 0
            || self.charges_unlogged != 0
            || self.unpriced.count != 0
    }

    // `usageAddTurn`: each sum in the page's order of operations.
    fn add(&mut self, Fact { row, tokens, price }: &Fact<'_>) {
        self.turns += 1;
        for (set, value) in [
            (&mut self.sessions, &row.session_id),
            (&mut self.working_directories, &row.working_directory),
        ] {
            if !set.contains(value) {
                set.insert(value.clone());
            }
        }
        let sums = &mut self.tokens;
        sums.input += tokens.input as f64;
        match tokens.output {
            None => self.output_unrecorded += 1,
            Some(output) => sums.output += output as f64,
        }
        if row.output_source == Some(OutputSource::Telemetry) {
            self.output_recovered += 1;
        }
        if output_unchecked(row) {
            self.output_unchecked += 1;
        }
        sums.cache_read += tokens.cache_read.unwrap_or(0) as f64;
        sums.cache_write_5m += tokens.cache_write_5m.unwrap_or(0) as f64;
        sums.cache_write_1h += tokens.cache_write_1h.unwrap_or(0) as f64;
        sums.cache_write += tokens.cache_write_unclassified.unwrap_or(0) as f64;
        if tokens.cache_write_5m.is_none()
            && tokens.cache_write_1h.is_none()
            && tokens.cache_write_unclassified.is_none()
        {
            self.cache_write_unreported += 1;
            if row.runtime == RUNTIME_CODEX {
                self.codex_cache_write_unreported += 1;
            }
            if row.runtime == RUNTIME_ANTIGRAVITY {
                self.antigravity_cache_write_unreported += 1;
            }
        }
        // Thinking is part of output, so an unrecorded output's thinking is unrecorded too.
        if let (Some(_), Some(thinking)) = (tokens.output, row.thinking_tokens) {
            sums.thinking += thinking as f64;
            self.thinking_reported += 1;
        }
        match price {
            TurnPrice::Unpriced(reason) => {
                self.unpriced.count += 1;
                let reasons = &mut self.unpriced.reasons;
                *match reason {
                    UnpricedReason::UnknownModel => &mut reasons.unknown_model,
                    UnpricedReason::BeforeFirstEpoch => &mut reasons.before_first_epoch,
                    UnpricedReason::BeforeFirstMapping => &mut reasons.before_first_mapping,
                    UnpricedReason::CacheWriteTtlUnknown => &mut reasons.cache_write_ttl_unknown,
                    UnpricedReason::UnknownRuntime => &mut reasons.unknown_runtime,
                    UnpricedReason::LongContextUnknown => &mut reasons.long_context_unknown,
                } += 1;
            }
            TurnPrice::Priced(priced) => {
                let (exact, by_class) = (priced.exact, &priced.by_class);
                self.cost.add(exact.map(|exact| exact.total()), priced.cost);
                let classes = &mut self.cost_by_class;
                classes
                    .input
                    .add(exact.map(|exact| exact.input), by_class.input);
                classes
                    .cache_read
                    .add(exact.map(|exact| exact.cache_read), by_class.cache_read);
                classes
                    .cache_write
                    .add(exact.map(|exact| exact.cache_write), by_class.cache_write);
                classes
                    .output
                    .add(exact.map(|exact| exact.output), by_class.output);
                if priced.unreported_cache {
                    self.unreported_cache += 1;
                }
                if priced.charges_unlogged {
                    self.charges_unlogged += 1;
                }
                if priced.long_context == Some(true) {
                    self.long_context += 1;
                }
            }
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolCost {
    priced_turns: u64,
    total_cost: Cost,
    named_cost: Cost,
}

// An exact amount in billionths of a dollar, answered as a decimal string.
#[derive(Default)]
struct Exact(u128);

impl Serialize for Exact {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&self.0)
    }
}

// The exact comparison cost; a Turn whose rate has no exact amount leaves the total unavailable.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ComparisonCost {
    total: Option<Exact>,
    by_repository: Groups<Option<String>, Exact>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Figures {
    start: Option<Day>,
    end: Option<Day>,
    day_count: i64,
    days: Option<Vec<(Day, Tally)>>,
    total: Tally,
    by_week: Groups<Day>,
    by_month: Groups<Day>,
    by_model: Groups<String>,
    by_repository: Groups<Option<String>>,
    by_thread: Groups<&'static str>,
    by_agent_type: Groups<Option<String>>,
    by_start_type: Groups<StartType>,
    sessions: Sessions,
    by_weekday_hour: [[u64; 24]; 7],
    by_tool_work_item_cost: Groups<String, ToolCost>,
    comparison_cost: Option<ComparisonCost>,
    tokens_processed: f64,
    cache_hit_ratio: Option<f64>,
    average_cost_per_day: Option<f64>,
}

// The breakdowns the summary answers for the selected period alone.
#[derive(Default)]
struct Breakdowns {
    daily_by_tool: Option<Vec<DailyTool>>,
    // `[turns, sessions]` pairs by ascending Turn count, over every session.
    session_turns: Vec<(u64, usize)>,
}

// One tool's Turns on one local day: its processed tokens and priced cost, the cost complete only
// when no lower-bound condition holds for those Turns.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DailyTool {
    day: Day,
    runtime: String,
    turns: u64,
    tokens: f64,
    cost: Cost,
    cost_complete: bool,
}

// A session's Turns in the selection, with the runtimes, repositories and first instant its row
// in the sessions table shows.
struct Session {
    tally: Tally,
    runtimes: HashSet<String>,
    repositories: HashSet<Option<String>>,
    first_ms: i64,
    // Distinct, in the order their first Turn arrived.
    work_items: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RankedSession {
    id: String,
    tally: Tally,
    runtimes: Vec<String>,
    repositories: Vec<Option<String>>,
    first_ms: i64,
    work_items: Vec<String>,
}

// The sessions, costliest first, cut to a limit, none cutting nothing; the counts are of every
// session.
#[derive(Serialize)]
struct Sessions {
    ranked: Vec<RankedSession>,
    count: usize,
    unpriced: usize,
}

impl Sessions {
    // Costliest first, and a session without a priced Turn after every one with, since Unpriced
    // is not zero; ties go to the most tokens processed, then the earliest first Turn, then the
    // session id.
    fn ranked(sessions: Groups<String, Session>, limit: Option<u32>) -> Self {
        let mut ranked = sessions.entries;
        let count = ranked.len();
        let unpriced = ranked
            .iter()
            .filter(|(_, session)| session.tally.all_unpriced())
            .count();
        ranked.sort_by(|(id, session), (other_id, other)| {
            let (tally, other_tally) = (&session.tally, &other.tally);
            tally
                .all_unpriced()
                .cmp(&other_tally.all_unpriced())
                .then(descending(tally.cost.dollars(), other_tally.cost.dollars()))
                .then(descending(
                    tally.tokens.processed(),
                    other_tally.tokens.processed(),
                ))
                .then(session.first_ms.cmp(&other.first_ms))
                .then(id.encode_utf16().cmp(other_id.encode_utf16()))
        });
        if let Some(limit) = limit {
            ranked.truncate(limit as usize);
        }
        let ranked = ranked
            .into_iter()
            .map(|(id, session)| {
                let mut repositories: Vec<Option<String>> =
                    session.repositories.into_iter().collect();
                repositories.sort_by_cached_key(|repository| repository.as_deref().map(code_units));
                RankedSession {
                    id,
                    runtimes: sorted(&session.runtimes),
                    repositories,
                    first_ms: session.first_ms,
                    work_items: session.work_items,
                    tally: session.tally,
                }
            })
            .collect();
        Self {
            ranked,
            count,
            unpriced,
        }
    }
}

// JavaScript's `b - a` sort order: the larger first, and values it cannot compare held equal.
fn descending(a: f64, b: f64) -> Ordering {
    b.partial_cmp(&a).unwrap_or(Ordering::Equal)
}

// A string's UTF-16 code units, whose order is JavaScript's string order.
fn code_units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn sorted(texts: &HashSet<String>) -> Vec<String> {
    let mut texts: Vec<String> = texts.iter().cloned().collect();
    texts.sort_by_cached_key(|text| code_units(text));
    texts
}

// What the headline change reads of the baseline period's figures.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Baseline {
    total: Tally,
    tokens_processed: f64,
}

// The Cost trend day's figures, its sessions never cut.
#[derive(Serialize)]
struct CostDay {
    total: Tally,
    sessions: Sessions,
}

#[derive(Clone, Serialize)]
struct AllowanceDay {
    day: Day,
    peak: Option<f64>,
    resets: Vec<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Allowance {
    start: Option<Day>,
    end: Option<Day>,
    day_count: i64,
    days: Option<Vec<AllowanceDay>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionDay {
    day: Day,
    tally: Tally,
    first: i64,
    last: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnCounts {
    input: u64,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
    output: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionTurn {
    identity: String,
    time: i64,
    model: String,
    output_unchecked: bool,
    counts: TurnCounts,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionDetail {
    tally: Tally,
    by_model: Groups<String>,
    days: Vec<SessionDay>,
    by_work_item: Groups<Option<String>>,
    turns: Vec<SessionTurn>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UsageSummary {
    figures: Figures,
    daily_by_tool: Option<Vec<DailyTool>>,
    session_turns: Vec<(u64, usize)>,
    baseline: Option<Baseline>,
    comparison: Option<Figures>,
    branches: Vec<String>,
    paths: Vec<(Option<String>, Vec<String>)>,
    allowance: Allowance,
    cost_day: Option<CostDay>,
    session: Option<SessionDetail>,
    pull_requests: Option<PullRequests>,
    work_items: Option<WorkItems>,
}

// Pages need only their own selection. A summary request also answers the fixed tool pills,
// even those with no Turns. Other runtime names can still be requested as the primary.
pub(super) fn usage_summary(
    conn: &Connection,
    query: &UsageQuery,
) -> Result<UsageSummary, UsageFailure> {
    Ok(summaries(conn, query, &[query.runtime.as_deref()])?.remove(0))
}

pub(super) struct ToolSummaries {
    primary: UsageSummary,
    others: Vec<(Option<&'static str>, UsageSummary)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ToolSummariesWire<'a> {
    #[serde(flatten)]
    primary: SummaryWire<'a>,
    tool_summaries: Vec<(Option<&'static str>, SummaryWire<'a>)>,
}

impl ToolSummaries {
    pub(super) fn wire(&self, query: &UsageQuery) -> ToolSummariesWire<'_> {
        ToolSummariesWire {
            primary: self.primary.wire(query),
            tool_summaries: self
                .others
                .iter()
                .map(|(tool, summary)| (*tool, summary.wire(query)))
                .collect(),
        }
    }
}

pub(super) fn tool_summaries(
    conn: &Connection,
    query: &UsageQuery,
) -> Result<ToolSummaries, UsageFailure> {
    let primary = query.runtime.as_deref();
    let others: Vec<Option<&'static str>> = [
        None,
        Some(RUNTIME_CLAUDE_CODE),
        Some(RUNTIME_CODEX),
        Some(RUNTIME_ANTIGRAVITY),
    ]
    .into_iter()
    .filter(|tool| *tool != primary)
    .collect();
    let mut tools = vec![primary];
    tools.extend_from_slice(&others);
    let mut answers = summaries(conn, query, &tools)?.into_iter();
    Ok(ToolSummaries {
        primary: answers.next().expect("the primary is always requested"),
        others: others.into_iter().zip(answers).collect(),
    })
}

// Each window is validated once. The answers stay in tool order and borrow the same ordered
// Turns, so their floating-point sums have the same order as a single-tool request.
fn summaries(
    conn: &Connection,
    query: &UsageQuery,
    tools: &[Option<&str>],
) -> Result<Vec<UsageSummary>, UsageFailure> {
    let dates = query.range.dates();
    let mut branches = vec![HashSet::new(); tools.len()];
    let selected = select(conn, query, &query.range, tools, |turn| {
        // Branch choices ignore the branch filter itself.
        if let Some(branch) = &turn.row.branch {
            if query.repository.admits(turn.row.repository.as_deref())
                && dates.is_none_or(|dates| in_bounds(Some(dates), query.zone.day(turn.instant)))
            {
                for (&tool, names) in tools.iter().zip(&mut branches) {
                    if admits_runtime(tool, &turn.row.runtime) && !names.contains(branch) {
                        names.insert(branch.clone());
                    }
                }
            }
        }
    })?;
    let bounds = selected.bounds;
    let readings = tools
        .iter()
        .any(|&tool| admits_runtime(tool, RUNTIME_CODEX))
        .then(|| allowance(conn, query, true))
        .transpose()?;
    let mut answers = Vec::with_capacity(tools.len());
    for (&tool, branches) in tools.iter().zip(branches) {
        let mut breakdowns = Breakdowns::default();
        let figures = figures(
            query,
            bounds,
            selected.for_tool(tool),
            query.comparison_cost,
            query.session_limit,
            Some(&mut breakdowns),
        );
        let paths = figures
            .by_repository
            .entries
            .iter()
            .map(|(repository, tally)| (repository.clone(), sorted(&tally.working_directories)))
            .collect();
        answers.push(UsageSummary {
            daily_by_tool: breakdowns.daily_by_tool,
            session_turns: breakdowns.session_turns,
            figures,
            baseline: None,
            comparison: None,
            branches: sorted(&branches),
            paths,
            allowance: if admits_runtime(tool, RUNTIME_CODEX) {
                readings.as_ref().expect("Codex readings requested").clone()
            } else {
                allowance(conn, query, false)?
            },
            cost_day: None,
            session: None,
            pull_requests: None,
            work_items: None,
        });
    }
    if let Some(range) = &query.baseline {
        let before = select(conn, query, range, tools, |_| {})?;
        for (&tool, answer) in tools.iter().zip(&mut answers) {
            let period = figures(
                query,
                before.bounds,
                before.for_tool(tool),
                false,
                query.session_limit,
                None,
            );
            answer.baseline = Some(Baseline {
                tokens_processed: period.tokens_processed,
                total: period.total,
            });
        }
    }
    if let Some(range) = &query.comparison {
        let comparison = select(conn, query, range, tools, |_| {})?;
        for (&tool, answer) in tools.iter().zip(&mut answers) {
            answer.comparison = Some(figures(
                query,
                comparison.bounds,
                comparison.for_tool(tool),
                true,
                query.session_limit,
                None,
            ));
        }
    }
    let day = query
        .cost_day
        .map(|day| {
            select(
                conn,
                query,
                &DateRange::Between { from: day, to: day },
                tools,
                |_| {},
            )
        })
        .transpose()?;
    for (&tool, answer) in tools.iter().zip(&mut answers) {
        if let Some(day) = &day {
            let period = figures(query, day.bounds, day.for_tool(tool), false, None, None);
            answer.cost_day = Some(CostDay {
                total: period.total,
                sessions: period.sessions,
            });
        }
        // A session opens from the Cost trend day's list when the query names a day.
        if let Some(session) = &query.session {
            let source = day.as_ref().unwrap_or(&selected);
            answer.session = session_detail(query, source.bounds, source.for_tool(tool), session);
        }
    }
    if let Some(PullRequestQuery { read }) = &query.pull_requests {
        let attribution = Attribution::new(&query.repository, read.as_ref());
        let cohorts = cohorts(conn, query, &attribution, bounds, tools)?;
        for ((&tool, answer), cohort) in tools.iter().zip(&mut answers).zip(cohorts) {
            // The page draws flows only for a whole, safe token count.
            let tokens = answer.figures.tokens_processed;
            let include_flows = tokens > 0.0 && tokens <= MAX_SAFE_INTEGER && tokens.fract() == 0.0;
            answer.pull_requests = Some(PullRequests {
                scoped: scoped(
                    query,
                    &attribution,
                    bounds,
                    selected.for_tool(tool),
                    include_flows,
                ),
                cohort,
            });
        }
    }
    if let Some(WorkItemQuery(loaded)) = &query.work_items {
        let items = work_items(conn, query, loaded, &selected, tools)?;
        for (answer, items) in answers.iter_mut().zip(items) {
            answer.work_items = Some(items);
        }
    }
    Ok(answers)
}

// How many items of a long list one answer carries.
pub(super) const USAGE_PAGE_LENGTH: u32 = 100;

// The items of a list from `offset`, at most a page of them, with the whole list's length.
#[derive(Serialize)]
struct Page<T> {
    items: Vec<T>,
    total: usize,
}

fn page<T: Clone>(items: &[T], offset: u32) -> Page<T> {
    let total = items.len();
    let start = total.min(offset as usize);
    let end = total.min(start + USAGE_PAGE_LENGTH as usize);
    Page {
        items: items[start..end].to_vec(),
        total,
    }
}

// The summary as the page receives it: each long list cut to its first page with its total, and
// repository paths left for the page to ask for.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SummaryWire<'a> {
    figures: &'a Figures,
    daily_by_tool: &'a Option<Vec<DailyTool>>,
    session_turns: &'a [(u64, usize)],
    baseline: &'a Option<Baseline>,
    comparison: &'a Option<Figures>,
    branches: BranchesWire,
    allowance: &'a Allowance,
    cost_day: Option<CostDayWire<'a>>,
    session: Option<SessionWire<'a>>,
    pull_requests: Option<PullRequestsWire<'a>>,
    work_items: &'a Option<WorkItems>,
}

// `picked_has_usage` says whether the picked branch is among the branches before the branch filter,
// null when no branch is picked.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BranchesWire {
    #[serde(flatten)]
    page: Page<String>,
    picked_has_usage: Option<bool>,
}

#[derive(Serialize)]
struct CostDayWire<'a> {
    total: &'a Tally,
    sessions: SessionsWire<'a>,
}

#[derive(Serialize)]
struct SessionsWire<'a> {
    ranked: Vec<&'a RankedSession>,
    count: usize,
    unpriced: usize,
}

// `peak` is the largest Turn of the whole session, its unrecorded counts taken as none.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionWire<'a> {
    tally: &'a Tally,
    by_model: &'a Groups<String>,
    days: &'a [SessionDay],
    by_work_item: &'a Groups<Option<String>>,
    turns: Page<&'a SessionTurn>,
    peak: u64,
}

#[derive(Serialize)]
struct PullRequestsWire<'a> {
    scoped: ScopedWire<'a>,
    cohort: &'a Cohort,
}

// `unlinked_branches` counts the named branches of every unlinked row by reason.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScopedWire<'a> {
    pull_requests: Vec<&'a Linked>,
    unlinked: Page<&'a Unlinked>,
    unlinked_branches: Vec<(&'static str, usize)>,
    unlinked_by_reason: &'a Groups<&'static str>,
    unmatched: &'a [Unmatched],
    matched: u64,
    flows: Vec<(&'a String, Vec<(&'static str, FlowWire<'a>)>)>,
}

// An outcome's total, with its groups only where the page lists them: a matched flow's pull
// requests. An unlinked flow's rows are asked for when it is picked; an other-unlinked flow sends
// its Turns by reason.
#[derive(Serialize)]
struct FlowWire<'a> {
    tally: &'a Tally,
    groups: &'a [(FlowKey, Tally)],
    #[serde(skip_serializing_if = "Option::is_none")]
    reasons: Option<&'a [ReasonTotal]>,
}

impl UsageSummary {
    pub(super) fn wire<'a>(&'a self, query: &UsageQuery) -> SummaryWire<'a> {
        let picked_has_usage = match &query.branch {
            Filter::Value { value } => Some(self.branches.contains(value)),
            Filter::All | Filter::Unattributed => None,
        };
        SummaryWire {
            figures: &self.figures,
            daily_by_tool: &self.daily_by_tool,
            session_turns: &self.session_turns,
            baseline: &self.baseline,
            comparison: &self.comparison,
            branches: BranchesWire {
                page: page(&self.branches, 0),
                picked_has_usage,
            },
            allowance: &self.allowance,
            cost_day: self.cost_day.as_ref().map(|day| CostDayWire {
                total: &day.total,
                sessions: SessionsWire {
                    ranked: page(&day.sessions.ranked.iter().collect::<Vec<_>>(), 0).items,
                    count: day.sessions.count,
                    unpriced: day.sessions.unpriced,
                },
            }),
            session: self.session.as_ref().map(|session| SessionWire {
                tally: &session.tally,
                by_model: &session.by_model,
                days: &session.days,
                by_work_item: &session.by_work_item,
                turns: page(&session.turns.iter().collect::<Vec<_>>(), 0),
                peak: session
                    .turns
                    .iter()
                    .map(|turn| {
                        let counts = &turn.counts;
                        counts.input
                            + counts.cache_read.unwrap_or(0)
                            + counts.cache_write.unwrap_or(0)
                            + counts.output.unwrap_or(0)
                    })
                    .max()
                    .expect("a session detail has a Turn"),
            }),
            pull_requests: self.pull_requests.as_ref().map(|pull_requests| {
                let scoped = &pull_requests.scoped;
                PullRequestsWire {
                    scoped: ScopedWire {
                        pull_requests: scoped
                            .pull_requests
                            .entries
                            .iter()
                            .map(|(_, linked)| linked)
                            .collect(),
                        unlinked: page(&scoped.unlinked_in_order(), 0),
                        unlinked_branches: scoped
                            .unlinked_by_reason
                            .entries
                            .iter()
                            .map(|(reason, _)| {
                                let named = scoped.unlinked.entries.iter().filter(|(_, row)| {
                                    row.reason == *reason && row.branch.is_some()
                                });
                                (*reason, named.count())
                            })
                            .collect(),
                        unlinked_by_reason: &scoped.unlinked_by_reason,
                        unmatched: &scoped.unmatched,
                        matched: scoped.matched,
                        flows: scoped
                            .flows
                            .entries
                            .iter()
                            .map(|(runtime, outcomes)| {
                                let outcomes = outcomes.entries.iter().map(|(outcome, flow)| {
                                    let groups = match *outcome {
                                        "matched" => flow.groups.entries.as_slice(),
                                        _ => &[],
                                    };
                                    let reasons = (*outcome == OTHER_UNLINKED).then(|| {
                                        scoped
                                            .reasons
                                            .iter()
                                            .find(|(other, _)| other == runtime)
                                            .map(|(_, reasons)| reasons.as_slice())
                                            .expect("an other-unlinked flow has its reasons")
                                    });
                                    (
                                        *outcome,
                                        FlowWire {
                                            tally: &flow.total,
                                            groups,
                                            reasons,
                                        },
                                    )
                                });
                                (runtime, outcomes.collect())
                            })
                            .collect(),
                    },
                    cohort: &pull_requests.cohort,
                }
            }),
            work_items: &self.work_items,
        }
    }

    // A page of `list` from `offset` as JSON text, each list in the order `wire` answers it.
    pub(super) fn page_of(&self, list: &PageList, offset: u32) -> String {
        match list {
            PageList::Branches { search } => {
                let search = search.to_lowercase();
                let found: Vec<&String> = self
                    .branches
                    .iter()
                    .filter(|branch| branch.to_lowercase().contains(&search))
                    .collect();
                serde_json::to_string(&page(&found, offset))
            }
            PageList::Paths { repositories } => {
                let pairs: Vec<(&Option<String>, &String)> = repositories
                    .iter()
                    .filter_map(|sent| self.paths.iter().find(|(repository, _)| repository == sent))
                    .flat_map(|(repository, paths)| {
                        paths.iter().map(move |path| (repository, path))
                    })
                    .collect();
                serde_json::to_string(&page(&pairs, offset))
            }
            PageList::Unlinked { flow } => {
                let rows: Vec<UnlinkedWire> =
                    self.pull_requests
                        .as_ref()
                        .map_or_else(Vec::new, |pull_requests| {
                            let scoped = &pull_requests.scoped;
                            let rows = scoped.unlinked_in_order().into_iter();
                            match flow {
                                None => rows.map(|row| UnlinkedWire::of(row, &row.tally)).collect(),
                                Some(UnlinkedFlow { runtime, outcome }) => {
                                    let groups = scoped
                                        .flows
                                        .get(runtime)
                                        .and_then(|outcomes| outcomes.get(outcome.as_str()))
                                        .map(|flow| &flow.groups);
                                    rows.filter_map(|row| {
                                        let key = FlowKey::Unlinked {
                                            branch: row.branch.clone(),
                                            reason: row.reason,
                                        };
                                        let tally = groups?.get(&key)?;
                                        Some(UnlinkedWire::of(row, tally))
                                    })
                                    .collect()
                                }
                            }
                        });
                serde_json::to_string(&page(&rows, offset))
            }
            PageList::DaySessions => {
                let ranked: Vec<&RankedSession> = self
                    .cost_day
                    .as_ref()
                    .map_or_else(Vec::new, |day| day.sessions.ranked.iter().collect());
                serde_json::to_string(&page(&ranked, offset))
            }
            PageList::SessionTurns => {
                let turns: Vec<&SessionTurn> = self
                    .session
                    .as_ref()
                    .map_or_else(Vec::new, |session| session.turns.iter().collect());
                serde_json::to_string(&page(&turns, offset))
            }
        }
        // All numeric values are finite.
        .expect("a usage page serialises")
    }
}

// A long list the page asks the next page of. A branch search keeps the branches whose lowercase
// name holds the search's; paths follow the repositories in the order sent; an unlinked flow keeps
// its own rows with its own tallies.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum PageList {
    Branches { search: String },
    Paths { repositories: Vec<Option<String>> },
    Unlinked { flow: Option<UnlinkedFlow> },
    DaySessions,
    SessionTurns,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UnlinkedFlow {
    runtime: String,
    outcome: String,
}

// An unlinked row as its list answers it, the tally of its scope or of its flow.
#[derive(Clone, Serialize)]
struct UnlinkedWire<'a> {
    branch: &'a Option<String>,
    reason: &'static str,
    tally: &'a Tally,
}

impl<'a> UnlinkedWire<'a> {
    fn of(row: &'a Unlinked, tally: &'a Tally) -> Self {
        Self {
            branch: &row.branch,
            reason: row.reason,
            tally,
        }
    }
}

// A range's first and last local dates and its selected Turns.
struct Selection {
    bounds: Option<(i64, i64)>,
    turns: Vec<Turn>,
}

impl Selection {
    fn for_tool<'a>(&'a self, tool: Option<&'a str>) -> impl Iterator<Item = &'a Turn> {
        self.turns
            .iter()
            .filter(move |turn| admits_runtime(tool, &turn.row.runtime))
    }
}

// A range reads only the Turns whose timestamp text can fall on one of its local dates; All reads
// every Turn and spans the first to the last, whatever the filters. `each` sees every Turn read.
fn select(
    conn: &Connection,
    query: &UsageQuery,
    range: &DateRange,
    tools: &[Option<&str>],
    mut each: impl FnMut(&Turn),
) -> Result<Selection, UsageFailure> {
    let scan = match range.window() {
        Some((from, to)) => Scan::Window { from, to },
        None => Scan::Every,
    };
    let mut span: Option<(i64, i64)> = None;
    let mut selected = Vec::new();
    read_turns(conn, &scan, |turn| {
        span = Some(span.map_or((turn.instant, turn.instant), |(first, last)| {
            (first.min(turn.instant), last.max(turn.instant))
        }));
        each(&turn);
        if query.selects_location(&turn.row)
            && tools
                .iter()
                .any(|&tool| admits_runtime(tool, &turn.row.runtime))
        {
            selected.push(turn);
        }
    })?;
    let bounds = range
        .dates()
        .or_else(|| span.map(|(first, last)| (query.zone.day(first), query.zone.day(last))));
    Ok(Selection {
        bounds,
        turns: selected,
    })
}

// The Turns the view's figures count for `query`, in read order: the selected Turns on the range's
// local dates.
pub(super) fn selected_rows(
    conn: &Connection,
    query: &UsageQuery,
) -> Result<Vec<UsageRow>, UsageFailure> {
    let Selection { bounds, turns } = select(
        conn,
        query,
        &query.range,
        &[query.runtime.as_deref()],
        |_| {},
    )?;
    Ok(turns
        .into_iter()
        .filter(|turn| in_bounds(bounds, query.zone.day(turn.instant)))
        .map(|turn| turn.row)
        .collect())
}

// `usageDayInBounds`: no bounds hold no day.
fn in_bounds(bounds: Option<(i64, i64)>, day: i64) -> bool {
    bounds.is_some_and(|(start, end)| (start..=end).contains(&day))
}

// The period figures of the selected Turns, between the first and last local dates of `bounds`,
// its ranked sessions cut to `session_limit`, filling `breakdowns` when they are asked for.
fn figures<'a>(
    query: &UsageQuery,
    bounds: Option<(i64, i64)>,
    turns: impl Iterator<Item = &'a Turn>,
    comparison_cost: bool,
    session_limit: Option<u32>,
    breakdowns: Option<&mut Breakdowns>,
) -> Figures {
    let day_count = bounds.map_or(0, |(start, end)| end - start + 1);
    let mut total = Tally::default();
    let mut by_day: HashMap<i64, Tally> = HashMap::new();
    let mut by_day_tool: Option<HashMap<i64, HashMap<String, Tally>>> =
        (breakdowns.is_some() && day_count <= MAX_DAYS).then(HashMap::new);
    let mut by_week: Groups<Day> = Groups::default();
    let mut by_month: Groups<Day> = Groups::default();
    let mut by_model: Groups<String> = Groups::default();
    let mut by_repository: Groups<Option<String>> = Groups::default();
    let mut by_thread: Groups<&str> = Groups::default();
    let mut by_agent_type: Groups<Option<String>> = Groups::default();
    let mut by_start_type: Groups<StartType> = Groups::default();
    let mut sessions: Groups<String, Session> = Groups::default();
    let mut by_weekday_hour = [[0; 24]; 7];
    let mut by_tool_work_item_cost: Groups<String, ToolCost> = Groups::default();
    let mut comparison_cost = comparison_cost.then(|| ComparisonCost {
        total: Some(Exact(0)),
        by_repository: Groups::default(),
    });
    for Turn { row, instant } in turns {
        let local = query.zone.local_ms(*instant);
        let day = local.div_euclid(DAY_MS);
        if !in_bounds(bounds, day) {
            continue;
        }
        let date = calendar_date(day);
        let fact = Fact::on(row, date);
        if let (Some(comparison), TurnPrice::Priced(priced)) = (&mut comparison_cost, &fact.price) {
            match priced.exact.map(|exact| exact.total()) {
                None => comparison.total = None,
                Some(amount) => {
                    if let Some(total) = &mut comparison.total {
                        total.0 += amount;
                    }
                    comparison.by_repository.entry(row.repository.clone()).0 += amount;
                }
            }
        }
        total.add(&fact);
        let work_item = named_work_item(row);
        let tool = by_tool_work_item_cost.entry(row.runtime.clone());
        if let TurnPrice::Priced(priced) = &fact.price {
            let exact = priced.exact.map(|exact| exact.total());
            tool.priced_turns += 1;
            tool.total_cost.add(exact, priced.cost);
            if work_item.is_some() {
                tool.named_cost.add(exact, priced.cost);
            }
        }
        // 1970-01-01 was a Thursday; weekdays count from Sunday and weeks start on Monday.
        let weekday = (day + 4).rem_euclid(7);
        by_day.entry(day).or_default().add(&fact);
        if let Some(by_day_tool) = &mut by_day_tool {
            by_day_tool
                .entry(day)
                .or_default()
                .entry(row.runtime.clone())
                .or_default()
                .add(&fact);
            #[cfg(test)]
            DAY_TOOL_TURNS.set(DAY_TOOL_TURNS.get() + 1);
        }
        by_week.entry(Day(day - (weekday + 6) % 7)).add(&fact);
        by_month
            .entry(Day(days_from_civil(
                i64::from(date.year),
                i64::from(date.month),
                1,
            )))
            .add(&fact);
        by_model.entry(row.model.clone()).add(&fact);
        by_repository.entry(row.repository.clone()).add(&fact);
        let thread = match row.thread {
            Thread::Main => "main",
            Thread::Subagent => "subagent",
        };
        by_thread.entry(thread).add(&fact);
        if row.thread == Thread::Subagent {
            by_agent_type.entry(row.agent_type.clone()).add(&fact);
        }
        let session = sessions.entry_or(row.session_id.clone(), || Session {
            tally: Tally::default(),
            runtimes: HashSet::new(),
            repositories: HashSet::new(),
            first_ms: *instant,
            work_items: Vec::new(),
        });
        session.tally.add(&fact);
        if !session.runtimes.contains(&row.runtime) {
            session.runtimes.insert(row.runtime.clone());
        }
        if !session.repositories.contains(&row.repository) {
            session.repositories.insert(row.repository.clone());
        }
        session.first_ms = session.first_ms.min(*instant);
        if let Some(work_item) = work_item {
            if !session.work_items.contains(&work_item) {
                session.work_items.push(work_item);
            }
        }
        by_start_type
            .entry(row.start_type.unwrap_or(StartType::Unattributed))
            .add(&fact);
        by_weekday_hour[weekday as usize][(local.rem_euclid(DAY_MS) / HOUR_MS) as usize] += 1;
    }
    let dates = || {
        bounds
            .into_iter()
            .flat_map(|(start, end)| start..=end)
            .filter(|day| query.zone.occurs(*day))
    };
    let days = (day_count <= MAX_DAYS).then(|| {
        dates()
            .map(|day| (Day(day), by_day.remove(&day).unwrap_or_default()))
            .collect()
    });
    if let Some(breakdowns) = breakdowns {
        // Each day's tools in UTF-16 code-unit order of their ids.
        breakdowns.daily_by_tool = by_day_tool.map(|mut by_day_tool| {
            dates()
                .flat_map(|day| {
                    let mut tools: Vec<(String, Tally)> = by_day_tool
                        .remove(&day)
                        .unwrap_or_default()
                        .into_iter()
                        .collect();
                    tools.sort_by_cached_key(|(runtime, _)| code_units(runtime));
                    tools.into_iter().map(move |(runtime, tally)| DailyTool {
                        day: Day(day),
                        runtime,
                        turns: tally.turns,
                        tokens: tally.tokens.processed(),
                        cost: tally.cost,
                        cost_complete: !tally.lower_bound(),
                    })
                })
                .collect()
        });
        let mut by_turns: BTreeMap<u64, usize> = BTreeMap::new();
        for (_, session) in &sessions.entries {
            *by_turns.entry(session.tally.turns).or_default() += 1;
            #[cfg(test)]
            DISTRIBUTED_SESSIONS.set(DISTRIBUTED_SESSIONS.get() + 1);
        }
        breakdowns.session_turns = by_turns.into_iter().collect();
    }
    let prompt = total.tokens.prompt();
    Figures {
        start: bounds.map(|(start, _)| Day(start)),
        end: bounds.map(|(_, end)| Day(end)),
        day_count,
        days,
        tokens_processed: total.tokens.processed(),
        cache_hit_ratio: (prompt != 0.0).then(|| total.tokens.cache_read / prompt),
        average_cost_per_day: (day_count != 0).then(|| total.cost.dollars() / day_count as f64),
        total,
        by_week,
        by_month,
        by_model,
        by_repository,
        by_thread,
        by_agent_type,
        by_start_type,
        sessions: Sessions::ranked(sessions, session_limit),
        by_weekday_hour,
        by_tool_work_item_cost,
        comparison_cost,
    }
}

// One session's Turns in the selection, oldest first, and their model, local
// day and work item breakdowns, a Turn naming no work item under None; None when the selection
// holds none of its Turns.
fn session_detail<'a>(
    query: &UsageQuery,
    bounds: Option<(i64, i64)>,
    turns: impl Iterator<Item = &'a Turn>,
    session: &str,
) -> Option<SessionDetail> {
    let mut tally = Tally::default();
    let mut by_model: Groups<String> = Groups::default();
    let mut by_work_item: Groups<Option<String>> = Groups::default();
    let mut by_day: HashMap<i64, SessionDay> = HashMap::new();
    let mut session_turns = Vec::new();
    for Turn { row, instant } in turns {
        let day = query.zone.day(*instant);
        if row.session_id != session || !in_bounds(bounds, day) {
            continue;
        }
        let fact = Fact::on(row, calendar_date(day));
        let tokens = &fact.tokens;
        let cache_writes = [
            tokens.cache_write_5m,
            tokens.cache_write_1h,
            tokens.cache_write_unclassified,
        ];
        session_turns.push(SessionTurn {
            identity: serde_json::to_string(&[&row.runtime, &row.turn_id])
                .expect("an identity serialises"),
            time: *instant,
            model: row.model.clone(),
            output_unchecked: output_unchecked(row),
            counts: TurnCounts {
                input: tokens.input,
                cache_read: tokens.cache_read,
                cache_write: cache_writes
                    .iter()
                    .any(Option::is_some)
                    .then(|| cache_writes.iter().flatten().sum()),
                output: tokens.output,
            },
        });
        tally.add(&fact);
        by_model.entry(row.model.clone()).add(&fact);
        by_work_item.entry(named_work_item(row)).add(&fact);
        let session_day = by_day.entry(day).or_insert_with(|| SessionDay {
            day: Day(day),
            tally: Tally::default(),
            first: *instant,
            last: *instant,
        });
        session_day.tally.add(&fact);
        session_day.first = session_day.first.min(*instant);
        session_day.last = session_day.last.max(*instant);
    }
    if session_turns.is_empty() {
        return None;
    }
    session_turns.sort_by_key(|turn| turn.time);
    let mut days: Vec<SessionDay> = by_day.into_values().collect();
    days.sort_by_key(|session_day| session_day.day.0);
    Some(SessionDetail {
        tally,
        by_model,
        days,
        by_work_item,
        turns: session_turns,
    })
}

// The allowance days of the runtime filter's readings: a reading belongs to its local day,
// whose peak is its highest percentage and whose resets are every reading's; All spans the first
// to the last reading's day. A range reads only the readings whose timestamp text can fall on one
// of its local dates, and one of them it cannot read refuses the whole summary.
fn allowance(
    conn: &Connection,
    query: &UsageQuery,
    include_readings: bool,
) -> Result<Allowance, UsageFailure> {
    let dates = query.range.dates();
    let mut observed: HashMap<i64, (f64, BTreeSet<u64>)> = HashMap::new();
    if include_readings {
        let (condition, values) = match query.range.window() {
            Some((from, to)) => ("WHERE timestamp >= ?1 AND timestamp < ?2", vec![from, to]),
            None => ("", vec![]),
        };
        let mut statement = conn
            .prepare(&format!(
                "SELECT timestamp, used_percent, resets_at_seconds FROM allowance_readings {condition}"
            ))
            .map_err(store_error)?;
        let mut rows = statement
            .query(params_from_iter(values))
            .map_err(store_error)?;
        while let Some(stored) = rows.next().map_err(store_error)? {
            let (instant, reading) = decode_reading(stored)?;
            let day = query.zone.day(instant);
            if dates.is_some_and(|dates| !in_bounds(Some(dates), day)) {
                continue;
            }
            let (peak, resets) = observed
                .entry(day)
                .or_insert((reading.used_percent, BTreeSet::new()));
            *peak = peak.max(reading.used_percent);
            resets.extend(reading.resets_at_seconds);
        }
    }
    let bounds = dates.or_else(|| {
        let first = observed.keys().min()?;
        let last = observed.keys().max()?;
        Some((*first, *last))
    });
    let day_count = bounds.map_or(0, |(start, end)| end - start + 1);
    let days = (day_count <= MAX_DAYS).then(|| match bounds {
        Some((start, end)) if !observed.is_empty() => (start..=end)
            .filter(|day| query.zone.occurs(*day))
            .map(|day| {
                let (peak, resets) = observed
                    .remove(&day)
                    .map_or((None, Vec::new()), |(peak, resets)| {
                        (Some(peak), resets.into_iter().collect())
                    });
                AllowanceDay {
                    day: Day(day),
                    peak,
                    resets,
                }
            })
            .collect(),
        _ => Vec::new(),
    });
    Ok(Allowance {
        start: bounds.map(|(start, _)| Day(start)),
        end: bounds.map(|(_, end)| Day(end)),
        day_count,
        days,
    })
}

// A stored reading, checked by the rules the usage file's readings are read by, and its instant,
// which is never before the epoch.
fn decode_reading(stored: &Row<'_>) -> Result<(i64, WeeklyAllowance), UsageFailure> {
    let reading = allowance_from(stored).map_err(store_error)??;
    let instant = instant_ms(&reading.timestamp);
    if instant < 0 {
        return Err(UsageFailure::UsageStoreCorrupt);
    }
    Ok((instant, reading))
}

// What the Usage view reads of the whole store before its first summary: the filter options and
// the first and last instants of the Turns and of the allowance readings.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UsageExtent {
    display_name: Option<String>,
    turns: i64,
    allowance_by_runtime: Vec<(&'static str, i64)>,
    first_ms: Option<i64>,
    last_ms: Option<i64>,
    allowance_first_ms: Option<i64>,
    allowance_last_ms: Option<i64>,
    runtimes: Vec<String>,
    repositories: Vec<String>,
    unattributed_repository: bool,
}

// The store's extent. Its first and last Turns and readings are decoded, so one before the epoch
// or one that cannot be read refuses it; the others are counted and never decoded.
pub(super) fn usage_extent(conn: &Connection) -> Result<UsageExtent, UsageFailure> {
    let mut turns = 0;
    let mut runtimes = HashSet::new();
    let mut statement = conn
        .prepare("SELECT runtime, count(*) FROM turns GROUP BY runtime")
        .map_err(store_error)?;
    let counts = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(store_error)?;
    for counted in counts {
        let (runtime, count) = counted.map_err(store_error)?;
        turns += count;
        runtimes.insert(runtime);
    }
    let mut repositories = HashSet::new();
    let mut unattributed_repository = false;
    let mut statement = conn
        .prepare("SELECT DISTINCT repository FROM turns")
        .map_err(store_error)?;
    let recorded = statement
        .query_map([], |row| row.get::<_, Option<String>>(0))
        .map_err(store_error)?;
    for repository in recorded {
        // The page reads a blank repository as unrecorded.
        match repository.map_err(store_error)? {
            Some(repository) if !blank(&repository) => {
                repositories.insert(repository);
            }
            _ => unattributed_repository = true,
        }
    }
    let readings: i64 = conn
        .query_row("SELECT count(*) FROM allowance_readings", [], |row| {
            row.get(0)
        })
        .map_err(store_error)?;
    let (first_ms, last_ms) = instant_bounds(
        conn,
        &format!("SELECT {} FROM turns", TURN_COLUMNS.join(", ")),
        |row| Ok(decode(row)?.instant),
    )?
    .unzip();
    let (allowance_first_ms, allowance_last_ms) = instant_bounds(
        conn,
        "SELECT timestamp, used_percent, resets_at_seconds FROM allowance_readings",
        |row| Ok(decode_reading(row)?.0),
    )?
    .unzip();
    Ok(UsageExtent {
        display_name: meta(conn, "display_name")?.filter(|name| !name.is_empty()),
        turns,
        // Only Codex records allowance readings.
        allowance_by_runtime: if readings > 0 {
            vec![(RUNTIME_CODEX, readings)]
        } else {
            Vec::new()
        },
        first_ms,
        last_ms,
        allowance_first_ms,
        allowance_last_ms,
        runtimes: sorted(&runtimes),
        repositories: sorted(&repositories),
        unattributed_repository,
    })
}

// The first and last instants among the rows `select` reads, each read by `instant`, which never
// answers one before the epoch. Timestamp text sorts by local time, and a stored offset is under a
// day, so the row with the first or last instant is dated within a day of the UTC date of the
// first or last text's instant; only the rows dated within that day are decoded.
fn instant_bounds(
    conn: &Connection,
    select: &str,
    instant: impl Fn(&Row<'_>) -> Result<i64, UsageFailure>,
) -> Result<Option<(i64, i64)>, UsageFailure> {
    let at_end = |order: &str| -> Result<Option<i64>, UsageFailure> {
        let mut statement = conn
            .prepare(&format!("{select} ORDER BY timestamp {order} LIMIT 1"))
            .map_err(store_error)?;
        let mut rows = statement.query([]).map_err(store_error)?;
        rows.next().map_err(store_error)?.map(&instant).transpose()
    };
    let around = |end: i64, pick: fn(i64, i64) -> i64| -> Result<i64, UsageFailure> {
        let day = end.div_euclid(DAY_MS);
        let mut statement = conn
            .prepare(&format!(
                "{select} WHERE timestamp >= ?1 AND timestamp < ?2"
            ))
            .map_err(store_error)?;
        let mut rows = statement
            .query([calendar_date(day - 1).to_string(), text_before(day + 2)])
            .map_err(store_error)?;
        let mut picked = end;
        while let Some(row) = rows.next().map_err(store_error)? {
            picked = pick(picked, instant(row)?);
        }
        Ok(picked)
    };
    let (Some(first), Some(last)) = (at_end("ASC")?, at_end("DESC")?) else {
        return Ok(None);
    };
    Ok(Some((around(first, i64::min)?, around(last, i64::max)?)))
}

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const DEFAULT_BRANCH_WORK: &str = "Main/default-branch work";
const NO_MATCHING_PR: &str = "No matching PR";
const OTHER_UNLINKED: &str = "other-unlinked";

// How a Turn is attributed to a pull request: its branch decides, then its candidate's cutoff.
struct Attribution<'q> {
    repository: &'q Filter,
    read: Option<&'q PullRequestRead>,
    // Each head branch's decision across the whole read, a reused branch included.
    branches: HashMap<&'q str, Result<&'q PullRequest, &'static str>>,
}

impl<'q> Attribution<'q> {
    fn new(repository: &'q Filter, read: Option<&'q PullRequestRead>) -> Self {
        let mut heads: HashMap<&str, (bool, Vec<&PullRequest>)> = HashMap::new();
        for pull_request in read.iter().flat_map(|read| &read.pull_requests) {
            let (unavailable, same) = heads.entry(&pull_request.head_ref_name).or_default();
            match pull_request.head {
                Head::Same => same.push(pull_request),
                Head::Fork => {}
                Head::Unavailable => *unavailable = true,
            }
        }
        let branches = heads
            .into_iter()
            .map(|(branch, (unavailable, same))| {
                let decision = match (unavailable, same.as_slice()) {
                    (true, _) => Err("Head repository unavailable"),
                    (false, []) => Err(NO_MATCHING_PR),
                    (false, [candidate]) => Ok(*candidate),
                    (false, _) => Err("Ambiguous reused branch"),
                };
                (branch, decision)
            })
            .collect();
        Self {
            repository,
            read,
            branches,
        }
    }

    fn of_branch(&self, branch: Option<&str>) -> Result<&'q PullRequest, &'static str> {
        if matches!(self.repository, Filter::Unattributed) {
            return Err("Repository not recorded");
        }
        let branch = branch.ok_or("Branch not recorded")?;
        let default_branch = self.read.and_then(|read| read.default_branch.as_deref());
        if branch == "main" || branch == "master" || default_branch == Some(branch) {
            return Err(DEFAULT_BRANCH_WORK);
        }
        self.read.ok_or("PRs not checked")?;
        self.branches
            .get(branch)
            .copied()
            .unwrap_or(Err(NO_MATCHING_PR))
    }

    fn of_turn(&self, turn: &Turn) -> Result<&'q PullRequest, &'static str> {
        let candidate = self.of_branch(turn.row.branch.as_deref())?;
        match candidate.cutoff() {
            Some(cutoff) if i128::from(turn.instant) > i128::from(cutoff) => {
                Err("Recorded after PR closed")
            }
            _ => Ok(candidate),
        }
    }
}

// A pull request's Turns, answered by its id.
#[derive(Serialize)]
struct Linked {
    id: String,
    #[serde(skip)]
    number: u64,
    tally: Tally,
    tools: Vec<String>,
    // Each tool's priced cost, exact while every one of its priced Turns has an exact amount.
    #[serde(skip)]
    priced_cost_by_tool: HashMap<String, Cost>,
}

impl Linked {
    fn new(pull_request: &PullRequest) -> Self {
        Self {
            id: pull_request.id.clone(),
            number: pull_request.number,
            tally: Tally::default(),
            tools: Vec::new(),
            priced_cost_by_tool: HashMap::new(),
        }
    }

    fn add(&mut self, fact: &Fact<'_>) {
        self.tally.add(fact);
        let runtime = &fact.row.runtime;
        if !self.tools.contains(runtime) {
            self.tools.push(runtime.clone());
        }
        if let TurnPrice::Priced(priced) = &fact.price {
            self.priced_cost_by_tool
                .entry(runtime.clone())
                .or_default()
                .add(priced.exact.map(|exact| exact.total()), priced.cost);
        }
    }

    // The tool with the highest priced cost, compared in exact amounts when every tool has one,
    // a tie going to the first id in byte order; None without a priced Turn.
    fn primary_tool(&self) -> Option<&String> {
        let exact = self
            .priced_cost_by_tool
            .values()
            .all(|cost| cost.exact().is_some());
        self.priced_cost_by_tool
            .iter()
            .min_by(|(runtime, cost), (other, other_cost)| {
                let order = if exact {
                    other_cost.exact().cmp(&cost.exact())
                } else {
                    descending(cost.dollars(), other_cost.dollars())
                };
                order.then(runtime.cmp(other))
            })
            .map(|(runtime, _)| runtime)
    }
}

#[derive(Serialize)]
struct Unlinked {
    branch: Option<String>,
    reason: &'static str,
    tally: Tally,
}

#[derive(Serialize)]
struct Unmatched {
    id: String,
    reason: &'static str,
}

// A flow's group: a pull request, or a branch with the reason it is unlinked.
#[derive(Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(untagged)]
enum FlowKey {
    #[serde(rename_all = "camelCase")]
    PullRequest { pull_request_id: String },
    Unlinked {
        branch: Option<String>,
        reason: &'static str,
    },
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Scoped {
    #[serde(serialize_with = "values")]
    pull_requests: Groups<String, Linked>,
    #[serde(serialize_with = "values")]
    unlinked: Groups<FlowKey, Unlinked>,
    unlinked_by_reason: Groups<&'static str>,
    unmatched: Vec<Unmatched>,
    matched: u64,
    // By runtime, then outcome.
    flows: Groups<String, Groups<&'static str, Flow>>,
    // Each runtime's other-unlinked Turns by reason, in flows order, reasons in byte order.
    reasons: Vec<(String, Vec<ReasonTotal>)>,
}

#[derive(Serialize)]
struct ReasonTotal {
    reason: &'static str,
    turns: u64,
    tokens: f64,
}

impl Scoped {
    // The unlinked rows as the page lists them: by branch, a Turn without one last, ties kept in
    // the order their first Turn arrived.
    fn unlinked_in_order(&self) -> Vec<&Unlinked> {
        let mut rows: Vec<&Unlinked> = self.unlinked.entries.iter().map(|(_, row)| row).collect();
        rows.sort_by(|row, other| match (&row.branch, &other.branch) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(branch), Some(other)) => branch.encode_utf16().cmp(other.encode_utf16()),
        });
        rows
    }
}

// One runtime's outcome: its Turns by group, with their total. Answered as its groups alone.
#[derive(Default)]
struct Flow {
    total: Tally,
    groups: Groups<FlowKey>,
}

impl Serialize for Flow {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.groups.serialize(serializer)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Priced {
    id: String,
    #[serde(skip)]
    number: u64,
    cost: f64,
    lower_bound: bool,
    tools: Vec<String>,
    primary_tool: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Cohort {
    merged: usize,
    with_usage: usize,
    unpriced: usize,
    costs: Vec<Linked>,
    priced: Vec<Priced>,
    partial: bool,
}

#[derive(Serialize)]
struct PullRequests {
    scoped: Scoped,
    cohort: Cohort,
}

// The repository partition of the selected Turns inside the range.
fn scoped<'a>(
    query: &UsageQuery,
    attribution: &Attribution<'_>,
    bounds: Option<(i64, i64)>,
    turns: impl Iterator<Item = &'a Turn>,
    include_flows: bool,
) -> Scoped {
    let mut scoped = Scoped::default();
    for turn in turns {
        let day = query.zone.day(turn.instant);
        if !in_bounds(bounds, day) {
            continue;
        }
        let fact = Fact::on(&turn.row, calendar_date(day));
        let linked = attribution.of_turn(turn);
        let key = match linked {
            Ok(pull_request) => FlowKey::PullRequest {
                pull_request_id: pull_request.id.clone(),
            },
            Err(reason) => FlowKey::Unlinked {
                branch: turn.row.branch.clone(),
                reason,
            },
        };
        match linked {
            Ok(pull_request) => {
                scoped
                    .pull_requests
                    .entry_or(pull_request.id.clone(), || Linked::new(pull_request))
                    .add(&fact);
                scoped.matched += 1;
            }
            Err(reason) => {
                scoped
                    .unlinked
                    .entry_or(key.clone(), || Unlinked {
                        branch: turn.row.branch.clone(),
                        reason,
                        tally: Tally::default(),
                    })
                    .tally
                    .add(&fact);
                scoped.unlinked_by_reason.entry(reason).add(&fact);
            }
        }
        if include_flows && attribution.read.is_some() {
            let outcome = match linked {
                Ok(_) => "matched",
                Err(DEFAULT_BRANCH_WORK) => "default-branch",
                Err(NO_MATCHING_PR) => "unlinked-branch",
                Err(_) => OTHER_UNLINKED,
            };
            let flow = scoped.flows.entry(turn.row.runtime.clone()).entry(outcome);
            flow.total.add(&fact);
            flow.groups.entry(key).add(&fact);
        }
    }
    scoped.reasons = scoped
        .flows
        .entries
        .iter()
        .filter_map(|(runtime, outcomes)| {
            let flow = outcomes.get(OTHER_UNLINKED)?;
            let mut by_reason: BTreeMap<&'static str, ReasonTotal> = BTreeMap::new();
            for (key, tally) in &flow.groups.entries {
                let FlowKey::Unlinked { reason, .. } = key else {
                    unreachable!("an other-unlinked group is a branch with its reason")
                };
                let total = by_reason.entry(reason).or_insert(ReasonTotal {
                    reason,
                    turns: 0,
                    tokens: 0.0,
                });
                total.turns += tally.turns;
                total.tokens += tally.tokens.processed();
            }
            Some((runtime.clone(), by_reason.into_values().collect()))
        })
        .collect();
    for pull_request in attribution.read.iter().flat_map(|read| &read.pull_requests) {
        if !scoped
            .pull_requests
            .positions
            .contains_key(&pull_request.id)
        {
            scoped.unmatched.push(Unmatched {
                id: pull_request.id.clone(),
                reason: match pull_request.head {
                    Head::Same => "No recorded matching usage",
                    Head::Fork => "Fork head repository differs",
                    Head::Unavailable => "Head repository unavailable",
                },
            });
        }
    }
    scoped
}

// The pull requests merged inside the range, each with its Turns from any day up to its merge. A
// cohort branch is read whole, so a damaged Turn on it refuses the summary whatever its date.
fn cohorts(
    conn: &Connection,
    query: &UsageQuery,
    attribution: &Attribution<'_>,
    bounds: Option<(i64, i64)>,
    tools: &[Option<&str>],
) -> Result<Vec<Cohort>, UsageFailure> {
    let cohort_bounds = match query.range {
        DateRange::All => bounds.map(|(start, _)| (start, query.today.0)),
        DateRange::Between { .. } => bounds,
    };
    let eligible: HashSet<&str> = attribution
        .read
        .iter()
        .flat_map(|read| &read.pull_requests)
        .filter(|pull_request| {
            pull_request.merged_at_ms.is_some_and(|merged| {
                let day = query.zone.pull_request_day(merged);
                cohort_bounds.is_some_and(|(start, end)| {
                    (i128::from(start)..=i128::from(end)).contains(&day)
                })
            })
        })
        .map(|pull_request| pull_request.id.as_str())
        .collect();
    // Each group keeps its first Turn's store order, where the page adds it to its Map.
    let mut groups: Vec<Vec<_>> = tools.iter().map(|_| Vec::new()).collect();
    if let (Some(read), Filter::Value { value: repository }) = (attribution.read, &query.repository)
    {
        for pull_request in &read.pull_requests {
            let branch = pull_request.head_ref_name.as_str();
            let is_candidate = attribution
                .of_branch(Some(branch))
                .is_ok_and(|candidate| ptr::eq(candidate, pull_request));
            if !(is_candidate
                && eligible.contains(pull_request.id.as_str())
                && query.branch.admits(Some(branch)))
            {
                continue;
            }
            let scan = Scan::Branch {
                repository: repository.clone(),
                branch: branch.to_string(),
            };
            let mut branch_groups: Vec<_> = tools.iter().map(|_| None).collect();
            read_turns(conn, &scan, |turn| {
                let linked = attribution
                    .of_turn(&turn)
                    .is_ok_and(|candidate| ptr::eq(candidate, pull_request));
                if !linked || !query.selects_location(&turn.row) {
                    return;
                }
                let fact = Fact::on(&turn.row, calendar_date(query.zone.day(turn.instant)));
                for (&tool, group) in tools.iter().zip(&mut branch_groups) {
                    if !admits_runtime(tool, &turn.row.runtime) {
                        continue;
                    }
                    let (_, linked) = group.get_or_insert_with(|| {
                        let row = &turn.row;
                        let first = (
                            row.timestamp.clone(),
                            row.runtime.clone(),
                            row.turn_id.clone(),
                        );
                        (first, Linked::new(pull_request))
                    });
                    linked.add(&fact);
                }
            })?;
            for (groups, group) in groups.iter_mut().zip(branch_groups) {
                groups.extend(group);
            }
        }
    }
    Ok(groups
        .into_iter()
        .map(|mut groups| {
            groups.sort_by(|(first, _), (other, _)| first.cmp(other));
            let costs = groups.into_iter().map(|(_, linked)| linked).collect();
            cohort(eligible.len(), costs)
        })
        .collect())
}

fn cohort(merged: usize, costs: Vec<Linked>) -> Cohort {
    // A group whose every Turn is unpriced has no primary tool and is not priced.
    let mut priced: Vec<Priced> = costs
        .iter()
        .filter_map(|linked| {
            let tally = &linked.tally;
            let primary_tool = linked.primary_tool()?.clone();
            Some(Priced {
                id: linked.id.clone(),
                number: linked.number,
                cost: tally.cost.dollars(),
                lower_bound: tally.lower_bound(),
                tools: linked.tools.clone(),
                primary_tool,
            })
        })
        .collect();
    priced.sort_by(|priced, other| {
        priced
            .cost
            .total_cmp(&other.cost)
            .then(priced.number.cmp(&other.number))
    });
    Cohort {
        merged,
        with_usage: costs.len(),
        unpriced: costs.len() - priced.len(),
        partial: priced.iter().any(|priced| priced.lower_bound),
        costs,
        priced,
    }
}

// The selection's Turns inside the range, split by what they name; together they are the figures'
// total.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Lines {
    work_items: Tally,
    not_delivered: Tally,
    other_repositories: Tally,
    by_other_repository: Groups<Option<String>>,
    no_work_item: Tally,
}

// Each cohort item's Turns on any date, by its key, and the tools of each matched item by index.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ItemTallies {
    per_item: Groups<String>,
    matched_item_tools: Groups<usize, Vec<String>>,
}

impl ItemTallies {
    fn add(&mut self, item: usize, key: &str, fact: &Fact<'_>) {
        self.per_item.entry(key.to_string()).add(fact);
        let tools = self.matched_item_tools.entry(item);
        if !tools.contains(&fact.row.runtime) {
            tools.push(fact.row.runtime.clone());
        }
    }
}

// A parent's matched children and their Turns inside the range; both null for an ambiguous group.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ParentTally {
    matched_children: Option<usize>,
    tally: Option<Tally>,
    #[serde(skip)]
    matched: HashSet<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkItems {
    lines: Lines,
    #[serde(flatten)]
    all: ItemTallies,
    selected: Option<ItemTallies>,
    joined: usize,
    parents: Vec<ParentTally>,
}

// The selected Turns joined to the loaded work items. Lines and parents come from the range; the
// cohort items' tallies span every date, so they need a lifetime read, made only when some Turn
// reference names a cohort item, through the narrowest index the filters allow.
fn work_items(
    conn: &Connection,
    query: &UsageQuery,
    loaded: &WorkItemFields,
    selection: &Selection,
    tools: &[Option<&str>],
) -> Result<Vec<WorkItems>, UsageFailure> {
    let by_ref: HashMap<&str, usize> = loaded
        .refs
        .iter()
        .map(|(reference, item)| (reference.as_str(), *item))
        .collect();
    let item_of = |row: &UsageRow| {
        let reference = match loaded.source {
            WorkItemSource::Github => work_item_ref(row),
            WorkItemSource::Jira => jira_work_item_ref(row),
        }?;
        by_ref.get(reference.as_str()).copied()
    };
    // A child in two groups counts toward the later one.
    let child_parents: HashMap<usize, usize> = loaded
        .parents
        .iter()
        .enumerate()
        .flat_map(|(parent, group)| {
            group
                .children
                .iter()
                .flatten()
                .map(move |child| (*child, parent))
        })
        .collect();
    let mut answers: Vec<WorkItems> = tools
        .iter()
        .map(|_| WorkItems {
            lines: Lines::default(),
            all: ItemTallies::default(),
            selected: loaded.start_type.map(|_| ItemTallies::default()),
            joined: 0,
            parents: loaded
                .parents
                .iter()
                .map(|group| ParentTally {
                    matched_children: group.children.as_ref().map(|_| 0),
                    tally: group.children.as_ref().map(|_| Tally::default()),
                    matched: HashSet::new(),
                })
                .collect(),
        })
        .collect();
    for turn in &selection.turns {
        let day = query.zone.day(turn.instant);
        if !in_bounds(selection.bounds, day) {
            continue;
        }
        let row = &turn.row;
        let fact = Fact::on(row, calendar_date(day));
        let item = item_of(row);
        for (&tool, answer) in tools.iter().zip(&mut answers) {
            if !admits_runtime(tool, &row.runtime) {
                continue;
            }
            let WorkItems { lines, parents, .. } = answer;
            match item {
                Some(item) => {
                    if let Some(parent) =
                        child_parents.get(&item).map(|parent| &mut parents[*parent])
                    {
                        if let Some(tally) = &mut parent.tally {
                            tally.add(&fact);
                        }
                        parent.matched.insert(item);
                        parent.matched_children = Some(parent.matched.len());
                    }
                    lines.work_items.add(&fact);
                    if !loaded.items[item].delivered {
                        lines.not_delivered.add(&fact);
                    }
                }
                None if loaded.source == WorkItemSource::Jira
                    || row.repository.as_ref().is_none_or(|repository| {
                        !loaded
                            .project_repositories
                            .contains(&repository.to_lowercase())
                    }) =>
                {
                    lines.other_repositories.add(&fact);
                    lines
                        .by_other_repository
                        .entry(row.repository.clone())
                        .add(&fact);
                }
                None => lines.no_work_item.add(&fact),
            }
        }
    }
    let names_cohort = loaded
        .refs
        .iter()
        .any(|(_, item)| loaded.items[*item].in_cohort);
    if names_cohort {
        let scan = match (&query.repository, &query.branch) {
            (Filter::Value { value: repository }, Filter::Value { value: branch }) => {
                Scan::Branch {
                    repository: repository.clone(),
                    branch: branch.clone(),
                }
            }
            (Filter::Value { value: repository }, _) => Scan::Repository {
                repository: repository.clone(),
            },
            _ => Scan::Every,
        };
        read_turns(conn, &scan, |turn| {
            let row = &turn.row;
            let Some(item) = item_of(row).filter(|item| loaded.items[*item].in_cohort) else {
                return;
            };
            if !query.selects_location(row) {
                return;
            }
            let key = &loaded.items[item].key;
            let fact = Fact::on(row, calendar_date(query.zone.day(turn.instant)));
            for (&tool, answer) in tools.iter().zip(&mut answers) {
                if !admits_runtime(tool, &row.runtime) {
                    continue;
                }
                answer.all.add(item, key, &fact);
                if let Some(tallies) = &mut answer.selected {
                    if Some(row.start_type.unwrap_or(StartType::Unattributed)) == loaded.start_type
                    {
                        tallies.add(item, key, &fact);
                    }
                }
            }
        })?;
    }
    for answer in &mut answers {
        answer.joined = answer.all.per_item.entries.len();
    }
    Ok(answers)
}

#[cfg(test)]
mod tests;
