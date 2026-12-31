// The Usage view's figures, pull request partition and work item tallies for one selection, with
// its branches, paths, allowance days, compared periods, Cost trend day and opened session, read
// from the store and worked out as the reference engine in tests/_usage-reference-engine.js works
// them out from the usage file. Turns are read in date slices, in parallel, and the slices' sums merged
// in the order `write_usage_jsonl` writes Turns. While every sum is exact that order cannot change a
// figure; past that they are summed one by one in it, so every floating-point sum is the reference
// engine's own.
// The page resolves the query's inputs: its local dates, the time zone's offsets and the work items'
// cohort, references and parent groups.

use std::borrow::Borrow;
use std::cmp::Ordering;
use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::Hash;
use std::num::NonZero;
use std::path::Path;
use std::sync::atomic::{self, AtomicBool, AtomicUsize};
use std::sync::LazyLock;
use std::{io, panic, ptr, thread};

// No answer's order may come from one of these maps: each one's order differs from run to run.
use foldhash::{HashMap, HashMapExt, HashSet, HashSetExt};
use regex::Regex;
use rusqlite::{params_from_iter, Connection, OpenFlags, OptionalExtension, Row};
use serde::{Deserialize, Serialize, Serializer};

use super::database::{
    allowance_from, meta, open, store_error, stored_revision, turn_tokens, typed, TURN_COLUMNS,
};
use super::failure::UsageFailure;
use super::prices::{price_turn, CalendarDate, TurnPrice, TurnTokens, UnpricedReason};
use super::store::USAGE_LINE_MAX_BYTES;
use super::view_readable::{is_rfc3339_date_time, view_readable};
use super::{
    io_error, OutputSource, StartType, Thread, UsageRow, WeeklyAllowance, RUNTIME_ANTIGRAVITY,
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
// How many date slices a read is cut into: more than the cores, so a busy slice does not hold up the
// rest, and the same on every machine, so each one adds up alike.
const SLICES: i64 = 64;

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
    fn of(range: &DateRange) -> Self {
        match range.window() {
            Some((from, to)) => Self::Window { from, to },
            None => Self::Every,
        }
    }

    fn whole(&self) -> Slice<'_> {
        Slice {
            scan: self,
            from: None,
            to: None,
        }
    }

    fn sql(&self) -> String {
        self.whole().sql()
    }

    fn values(&self) -> Vec<&str> {
        self.whole().values()
    }

    // The timestamp texts that cut the scan's Turns into slices, evenly between the first and last
    // it holds; none when it holds no Turn. An end the page cannot read refuses the read, as reading
    // its Turn would.
    fn cuts(&self, conn: &Connection) -> Result<Vec<String>, UsageFailure> {
        let end = |order: &str| -> Result<Option<i64>, UsageFailure> {
            let sql = format!(
                "SELECT timestamp FROM {} ORDER BY timestamp {order} LIMIT 1",
                self.whole().source()
            );
            let text: Option<String> = conn
                .query_row(&sql, params_from_iter(self.values()), |row| row.get(0))
                .optional()
                .map_err(store_error)?;
            text.map(|text| {
                is_rfc3339_date_time(&text)
                    .then(|| instant_ms(&text))
                    .filter(|instant| *instant >= 0)
                    .ok_or(UsageFailure::UsageStoreCorrupt)
            })
            .transpose()
        };
        let (Some(first), Some(last)) = (end("ASC")?, end("DESC")?) else {
            return Ok(Vec::new());
        };
        let mut cuts: Vec<String> = (1..SLICES)
            .map(|slice| {
                let cut = first + (last - first) * slice / SLICES;
                let time = cut.rem_euclid(DAY_MS);
                format!(
                    "{}T{:02}:{:02}",
                    calendar_date(cut.div_euclid(DAY_MS)),
                    time / HOUR_MS,
                    time % HOUR_MS / 60_000
                )
            })
            // A cut is in UTC and a stored timestamp in its own offset, so a cut can fall outside the
            // window, where it would widen a slice past it.
            .filter(|cut| match self {
                Self::Window { from, to } => from < cut && cut < to,
                _ => true,
            })
            .collect();
        // The first text can name a later instant than the last, which counts the cuts down.
        cuts.sort_unstable();
        cuts.dedup();
        Ok(cuts)
    }
}

// The scan's Turns whose timestamp text sorts from `from` up to, not including, `to`. An end left open
// is the scan's own, so a damaged timestamp past every cut is still read.
struct Slice<'a> {
    scan: &'a Scan,
    from: Option<&'a str>,
    to: Option<&'a str>,
}

impl<'a> Slice<'a> {
    // Each comparison with the value it binds.
    fn terms(&self) -> Vec<(&'static str, &'a str)> {
        let (mut terms, from, to) = match self.scan {
            Scan::Window { from, to } => (vec![], Some(from.as_str()), Some(to.as_str())),
            Scan::Every => (vec![], None, None),
            Scan::Branch { repository, branch } => (
                vec![
                    ("repository =", repository.as_str()),
                    ("branch =", branch.as_str()),
                ],
                None,
                None,
            ),
            Scan::Repository { repository } => {
                (vec![("repository =", repository.as_str())], None, None)
            }
        };
        terms.extend(self.from.or(from).map(|from| ("timestamp >=", from)));
        terms.extend(self.to.or(to).map(|to| ("timestamp <", to)));
        terms
    }

    // The table and the rows of it the slice holds.
    fn source(&self) -> String {
        // Between two timestamps SQLite rates a branch's index no better than its repository's, which
        // would read every other branch's Turns too.
        let table = match self.scan {
            Scan::Branch { .. } => "turns INDEXED BY turns_branch",
            _ => "turns",
        };
        let terms: Vec<String> = self
            .terms()
            .iter()
            .enumerate()
            .map(|(index, (term, _))| format!("{term} ?{}", index + 1))
            .collect();
        if terms.is_empty() {
            table.to_string()
        } else {
            format!("{table} WHERE {}", terms.join(" AND "))
        }
    }

    fn sql(&self) -> String {
        format!(
            "SELECT {} FROM {} ORDER BY timestamp, runtime, turn_id",
            TURN_COLUMNS.join(", "),
            self.source()
        )
    }

    fn values(&self) -> Vec<&'a str> {
        self.terms().into_iter().map(|(_, value)| value).collect()
    }
}

// A Turn as the page reads it, with its instant in ms since the epoch.
struct Turn {
    row: UsageRow,
    instant: i64,
}

// Every Turn a scan's or slice's `sql` returns, each checked as the page reads it. One it cannot read
// refuses the whole summary; a Turn no scan returns is never decoded. A read told to `stop` ends at its
// next Turn.
fn read_turns(
    conn: &Connection,
    sql: &str,
    values: Vec<&str>,
    mut each: impl FnMut(Turn),
    stop: &AtomicBool,
) -> Result<(), UsageFailure> {
    let mut statement = conn.prepare(sql).map_err(store_error)?;
    let mut rows = statement
        .query(params_from_iter(values))
        .map_err(store_error)?;
    while let Some(row) = rows.next().map_err(store_error)? {
        if stop.load(atomic::Ordering::Relaxed) {
            return Err(UsageFailure::Cancelled);
        }
        each(decode(row)?);
    }
    Ok(())
}

// Every Turn the scan returns, added to what `start` makes: in slices joined by `merge`, or, when the
// merged sums are not `exact`, again from the first Turn to the last, since only then does the order of
// adding change a sum.
fn fold<A: Send>(
    conn: &Connection,
    scan: &Scan,
    start: impl Fn() -> A + Sync,
    add: impl Fn(&mut A, Turn) + Sync,
    merge: impl FnOnce(Vec<A>) -> Result<A, UsageFailure>,
    exact: impl Fn(&A) -> bool,
    stop: &AtomicBool,
) -> Result<A, UsageFailure> {
    let cuts = scan.cuts(conn)?;
    // A path that is not UTF-8 has no text to open again, so its store is read on this connection alone.
    if let (Some(path), false) = (conn.path(), cuts.is_empty()) {
        let merged = merge(read_slices(
            conn,
            Path::new(path),
            scan,
            &cuts,
            &start,
            &add,
            stop,
        )?)?;
        if exact(&merged) {
            return Ok(merged);
        }
    }
    let mut whole = start();
    read_turns(
        conn,
        &scan.sql(),
        scan.values(),
        |turn| add(&mut whole, turn),
        stop,
    )?;
    Ok(whole)
}

// Each slice between the cuts, in store order. Every worker reads through its own connection, on its
// own snapshot: at the caller's revision that holds the caller's Turns, and at another the read is
// refused, so an answer never mixes two states of the store. One failed slice fails the read.
fn read_slices<A: Send>(
    conn: &Connection,
    path: &Path,
    scan: &Scan,
    cuts: &[String],
    start: &(impl Fn() -> A + Sync),
    add: &(impl Fn(&mut A, Turn) + Sync),
    stop: &AtomicBool,
) -> Result<Vec<A>, UsageFailure> {
    let revision = stored_revision(conn)?;
    let count = cuts.len() + 1;
    let next = AtomicUsize::new(0);
    let read_until_none_is_left = || -> Result<Vec<(usize, A)>, UsageFailure> {
        let mut conn = open(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let snapshot = conn.transaction().map_err(store_error)?;
        if stored_revision(&snapshot)? != revision {
            return Err(UsageFailure::UsageChanged);
        }
        let mut read = Vec::new();
        loop {
            let index = next.fetch_add(1, atomic::Ordering::Relaxed);
            if index >= count {
                return Ok(read);
            }
            let slice = Slice {
                scan,
                from: index.checked_sub(1).map(|before| cuts[before].as_str()),
                to: cuts.get(index).map(String::as_str),
            };
            let mut answer = start();
            read_turns(
                &snapshot,
                &slice.sql(),
                slice.values(),
                |turn| add(&mut answer, turn),
                stop,
            )?;
            read.push((index, answer));
        }
    };
    let workers = thread::available_parallelism()
        .map_or(1, NonZero::get)
        .min(count);
    let mut slices = Vec::with_capacity(count);
    for read in in_parallel(vec![(); workers], |()| read_until_none_is_left())? {
        slices.extend(read?);
    }
    slices.sort_unstable_by_key(|(index, _)| *index);
    Ok(slices.into_iter().map(|(_, answer)| answer).collect())
}

// `work` on every item, each on its own thread, answered in the items' order. One item stays on this
// thread. A thread that cannot start is a failure, and a panic goes on in the caller.
fn in_parallel<T: Send, A: Send>(
    items: Vec<T>,
    work: impl Fn(T) -> A + Sync,
) -> Result<Vec<A>, UsageFailure> {
    if items.len() == 1 {
        return Ok(items.into_iter().map(work).collect());
    }
    let work = &work;
    thread::scope(|scope| {
        let threads = items
            .into_iter()
            .map(|item| thread::Builder::new().spawn_scoped(scope, move || work(item)))
            .collect::<io::Result<Vec<_>>>()
            .map_err(io_error)?;
        Ok(threads
            .into_iter()
            .map(|thread| {
                thread
                    .join()
                    .unwrap_or_else(|panicked| panic::resume_unwind(panicked))
            })
            .collect())
    })
}

fn decode(stored: &Row<'_>) -> Result<Turn, UsageFailure> {
    let mut row = typed(stored)?;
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

// The page's key pattern ends in a lookahead the regex crate lacks, so `jira_key` finds a key and
// `letter_or_number` refuses one a letter or number follows. Within a key only its hyphen is neither,
// and a digit follows that, so no key starts inside a refused one.
#[derive(Clone)]
struct Patterns {
    job_branch: Regex,
    job_folders: [Regex; 2],
    jira_key: Regex,
    letter_or_number: Regex,
}

static PATTERNS: LazyLock<Patterns> = LazyLock::new(|| Patterns {
    job_branch: pattern(r"^job/([1-9][0-9]{0,8})$"),
    job_folders: [
        pattern(r"(?:^|/)job-([1-9][0-9]{0,8})$"),
        pattern(r"/jobs/([1-9][0-9]{0,8})$"),
    ],
    jira_key: pattern(r"(?:^|[^\p{L}\p{N}])([A-Z][A-Z0-9]+-[1-9][0-9]*)"),
    letter_or_number: pattern(r"^[\p{L}\p{N}]"),
});

// Threads matching through one Regex wait on its shared scratch space; a clone has its own and costs
// no second compile.
thread_local! {
    static THREAD_PATTERNS: Patterns = PATTERNS.clone();
}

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
    let job = THREAD_PATTERNS.with(|patterns| {
        patterns
            .job_branch
            .captures(row.branch.as_deref().unwrap_or_default())
            .or_else(|| {
                // An Antigravity row has only its branch.
                (row.runtime != RUNTIME_ANTIGRAVITY)
                    .then(|| {
                        patterns
                            .job_folders
                            .iter()
                            .find_map(|folder| folder.captures(&row.working_directory))
                    })
                    .flatten()
            })
    })?;
    let (_, [number]) = job.extract();
    Some(format!("{}#{number}", repository.to_lowercase()))
}

fn jira_work_item_ref(row: &UsageRow) -> Option<String> {
    match &row.codex_work_item {
        Some(decision) => decision.as_str().strip_prefix("jira:").map(str::to_string),
        None => {
            let branch = row.branch.as_deref()?;
            THREAD_PATTERNS.with(|patterns| {
                let mut keys = patterns
                    .jira_key
                    .captures_iter(branch)
                    .filter_map(|captures| {
                        let end = captures.get_match().end();
                        let (_, [key]) = captures.extract();
                        (!patterns.letter_or_number.is_match(&branch[end..])).then_some(key)
                    });
                let first = keys.next()?;
                keys.all(|key| key == first).then(|| first.to_string())
            })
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
    // The key is cloned only for a new group.
    fn entry_or(&mut self, key: &K, start: impl FnOnce() -> V) -> &mut V {
        let position = match self.positions.get(key) {
            Some(&position) => position,
            None => self.push(key.clone(), start()),
        };
        &mut self.entries[position].1
    }

    fn push(&mut self, key: K, value: V) -> usize {
        let position = self.entries.len();
        self.positions.insert(key.clone(), position);
        self.entries.push((key, value));
        position
    }

    fn entry(&mut self, key: &K) -> &mut V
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

    // Whether the sums, and those of any of these Turns, are the same added in any order: whole
    // counts below 2^53 and exact amounts of money.
    fn exact(&self) -> bool {
        self.tokens.processed() <= MAX_SAFE_INTEGER
            && self.tokens.thinking <= MAX_SAFE_INTEGER
            && self.cost.exact().is_some()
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
        // Each cost is worked out once, not at every comparison.
        let mut ranked: Vec<(f64, String, Session)> = sessions
            .entries
            .into_iter()
            .map(|(id, session)| (session.tally.cost.dollars(), id, session))
            .collect();
        let count = ranked.len();
        let unpriced = ranked
            .iter()
            .filter(|(_, _, session)| session.tally.all_unpriced())
            .count();
        ranked.sort_by(|(cost, id, session), (other_cost, other_id, other)| {
            let (tally, other_tally) = (&session.tally, &other.tally);
            tally
                .all_unpriced()
                .cmp(&other_tally.all_unpriced())
                .then(descending(*cost, *other_cost))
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
            .map(|(_, id, session)| {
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
    let tools = [query.runtime.as_deref()];
    Ok(summaries(conn, query, &tools, &AtomicBool::new(false))?.remove(0))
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
    stop: &AtomicBool,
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
    let mut answers = summaries(conn, query, &tools, stop)?.into_iter();
    Ok(ToolSummaries {
        primary: answers.next().expect("the primary is always requested"),
        others: others.into_iter().zip(answers).collect(),
    })
}

// Each window is read and validated once, every Turn added to each tool that admits it. The answers
// stay in tool order.
fn summaries(
    conn: &Connection,
    query: &UsageQuery,
    tools: &[Option<&str>],
    stop: &AtomicBool,
) -> Result<Vec<UsageSummary>, UsageFailure> {
    let board = query
        .work_items
        .as_ref()
        .map(|WorkItemQuery(loaded)| Board::new(loaded, &query.range));
    let Period {
        bounds,
        tools: selected,
        kept,
        ..
    } = period(
        conn,
        query,
        &query.range,
        tools,
        &Asked {
            selection: true,
            comparison_cost: query.comparison_cost,
            board: board.as_ref(),
            keep: query.pull_requests.is_some()
                || (query.session.is_some() && query.cost_day.is_none()),
        },
        stop,
    )?;
    let readings = tools
        .iter()
        .any(|&tool| admits_runtime(tool, RUNTIME_CODEX))
        .then(|| allowance(conn, query, true))
        .transpose()?;
    let mut answers = Vec::with_capacity(tools.len());
    let mut items = Vec::with_capacity(tools.len());
    let selected = in_parallel(selected, |selected| {
        let mut breakdowns = Breakdowns::default();
        let figures = figures(query, bounds, selected.partial, Some(&mut breakdowns));
        (figures, breakdowns, selected.branches, selected.work_items)
    })?;
    for (&tool, (figures, breakdowns, branches, work_items)) in tools.iter().zip(selected) {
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
        items.extend(work_items);
    }
    if let Some(range) = &query.baseline {
        let before = period(conn, query, range, tools, &Asked::default(), stop)?;
        for (before, answer) in before.tools.into_iter().zip(&mut answers) {
            let total = before.partial.total;
            answer.baseline = Some(Baseline {
                tokens_processed: total.tokens.processed(),
                total,
            });
        }
    }
    if let Some(range) = &query.comparison {
        let asked = Asked {
            comparison_cost: true,
            ..Asked::default()
        };
        let compared = period(conn, query, range, tools, &asked, stop)?;
        for (tool, answer) in compared.tools.into_iter().zip(&mut answers) {
            answer.comparison = Some(figures(query, compared.bounds, tool.partial, None));
        }
    }
    // A session opens from the Cost trend day's list when the query names a day.
    let mut session_source = (bounds, &kept);
    let day_kept;
    if let Some(day) = query.cost_day {
        let asked = Asked {
            keep: query.session.is_some(),
            ..Asked::default()
        };
        let range = DateRange::Between { from: day, to: day };
        let day = period(conn, query, &range, tools, &asked, stop)?;
        for (tool, answer) in day.tools.into_iter().zip(&mut answers) {
            answer.cost_day = Some(CostDay {
                total: tool.partial.total,
                sessions: Sessions::ranked(tool.partial.sessions, None),
            });
        }
        day_kept = day.kept;
        session_source = (day.bounds, &day_kept);
    }
    if let Some(session) = &query.session {
        let (bounds, turns) = session_source;
        for (&tool, answer) in tools.iter().zip(&mut answers) {
            answer.session = session_detail(query, bounds, admitted(turns, tool), session);
        }
    }
    if let Some(PullRequestQuery { read }) = &query.pull_requests {
        let attribution = Attribution::new(&query.repository, read.as_ref());
        let cohorts = cohorts(conn, query, &attribution, bounds, tools, stop)?;
        for ((&tool, answer), cohort) in tools.iter().zip(&mut answers).zip(cohorts) {
            // The page draws flows only for a whole, safe token count.
            let tokens = answer.figures.tokens_processed;
            let include_flows = tokens > 0.0 && tokens <= MAX_SAFE_INTEGER && tokens.fract() == 0.0;
            answer.pull_requests = Some(PullRequests {
                scoped: scoped(
                    query,
                    &attribution,
                    bounds,
                    admitted(&kept, tool),
                    include_flows,
                ),
                cohort,
            });
        }
    }
    if let Some(board) = &board {
        if board.needs_lifetime_read() {
            for (items, lifetime) in items
                .iter_mut()
                .zip(lifetimes(conn, query, board, tools, stop)?)
            {
                items.lifetime = lifetime;
            }
        }
        for (answer, mut items) in answers.iter_mut().zip(items) {
            items.joined = items.lifetime.all.per_item.entries.len();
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

fn admitted<'a>(turns: &'a [Turn], tool: Option<&'a str>) -> impl Iterator<Item = &'a Turn> {
    turns
        .iter()
        .filter(move |turn| admits_runtime(tool, &turn.row.runtime))
}

// The first and last instants of Turns read so far, none before the first.
type Span = Option<(i64, i64)>;

fn joined(span: Span, other: Span) -> Span {
    match (span, other) {
        (Some((first, last)), Some((other_first, other_last))) => {
            Some((first.min(other_first), last.max(other_last)))
        }
        (span, other) => span.or(other),
    }
}

// A range's first and last local dates; All spans the first to the last Turn read, whatever the
// filters.
fn bounds_of(query: &UsageQuery, range: &DateRange, span: Span) -> Option<(i64, i64)> {
    range
        .dates()
        .or_else(|| span.map(|(first, last)| (query.zone.day(first), query.zone.day(last))))
}

// What a period's read gathers besides its figures. `selection` is the view's own period, which alone
// answers branch names and tallies by day and tool; `keep` holds its selected Turns whole, for the
// pull requests and an opened session.
#[derive(Default)]
struct Asked<'a> {
    selection: bool,
    comparison_cost: bool,
    board: Option<&'a Board<'a>>,
    keep: bool,
}

// A range's Turns as one read gathers them, the tools in the order asked for.
struct Period {
    bounds: Option<(i64, i64)>,
    span: Span,
    tools: Vec<ToolPeriod>,
    kept: Vec<Turn>,
}

struct ToolPeriod {
    partial: Partial,
    branches: HashSet<String>,
    work_items: Option<WorkItems>,
}

// A range reads only the Turns whose timestamp text can fall on one of its local dates; All reads
// every Turn.
fn period(
    conn: &Connection,
    query: &UsageQuery,
    range: &DateRange,
    tools: &[Option<&str>],
    asked: &Asked<'_>,
    stop: &AtomicBool,
) -> Result<Period, UsageFailure> {
    let scan = Scan::of(range);
    let dates = range.dates();
    let by_day_tool =
        asked.selection && dates.is_none_or(|dates| day_count(Some(dates)) <= MAX_DAYS);
    let start = |bounds| Period {
        bounds,
        span: None,
        tools: tools
            .iter()
            .map(|_| ToolPeriod {
                partial: Partial::new(asked.comparison_cost, by_day_tool),
                branches: HashSet::new(),
                work_items: asked.board.map(Board::start),
            })
            .collect(),
        kept: Vec::new(),
    };
    let read = |bounds| {
        fold(
            conn,
            &scan,
            || start(bounds),
            |period, turn| period.add(query, dates, tools, asked, turn),
            Period::merged,
            |period| period.tools.iter().all(ToolPeriod::exact),
            stop,
        )
    };
    let mut period = read(dates)?;
    period.bounds = bounds_of(query, range, period.span);
    // Where a zone's clocks went back over midnight, a Turn can fall on a later local day than the last
    // Turn's. All does not count it, which only a read that knows the bounds can tell.
    let all_in_bounds = period
        .tools
        .iter()
        .flat_map(|tool| tool.partial.by_day.keys())
        .all(|day| in_bounds(period.bounds, *day));
    if !all_in_bounds {
        period = read(period.bounds)?;
    }
    // All tallies its days by tool before their number is known.
    if day_count(period.bounds) > MAX_DAYS {
        for tool in &mut period.tools {
            tool.partial.by_day_tool = None;
        }
    }
    #[cfg(test)]
    for tallies in period
        .tools
        .iter()
        .filter_map(|tool| tool.partial.by_day_tool.as_ref())
        .flat_map(HashMap::values)
    {
        let turns: u64 = tallies.values().map(|tally| tally.turns).sum();
        DAY_TOOL_TURNS.set(DAY_TOOL_TURNS.get() + turns as usize);
    }
    Ok(period)
}

impl Period {
    // `dates` are the range's own; All's bounds are not known on its first read, which counts every day.
    fn add(
        &mut self,
        query: &UsageQuery,
        dates: Option<(i64, i64)>,
        tools: &[Option<&str>],
        asked: &Asked<'_>,
        turn: Turn,
    ) {
        let row = &turn.row;
        self.span = joined(self.span, Some((turn.instant, turn.instant)));
        let moment = Moment::of(&query.zone, turn.instant);
        if asked.selection {
            // Branch choices ignore the branch filter itself.
            if let Some(branch) = &row.branch {
                if query.repository.admits(row.repository.as_deref())
                    && dates.is_none_or(|dates| in_bounds(Some(dates), moment.day))
                {
                    for (&tool, period) in tools.iter().zip(&mut self.tools) {
                        if admits_runtime(tool, &row.runtime) && !period.branches.contains(branch) {
                            period.branches.insert(branch.clone());
                        }
                    }
                }
            }
        }
        if !query.selects_location(row)
            || !tools.iter().any(|&tool| admits_runtime(tool, &row.runtime))
        {
            return;
        }
        let counted = self.bounds.is_none() || in_bounds(self.bounds, moment.day);
        // A cohort item's Turns count on any date.
        let lifetime = asked.board.filter(|board| board.lifetime_with_period);
        if counted || lifetime.is_some() {
            let fact = Fact::on(row, moment.date);
            let by_job = work_item_ref(row);
            let jira_board = asked
                .board
                .is_some_and(|board| board.loaded.source == WorkItemSource::Jira);
            let by_key = if by_job.is_none() || jira_board {
                jira_work_item_ref(row)
            } else {
                None
            };
            let board_ref = if jira_board { &by_key } else { &by_job };
            let on_board = asked
                .board
                .map(|board| (board, board.place(row, board_ref.as_deref())));
            let named = by_job.as_deref().or(by_key.as_deref());
            for (&tool, period) in tools.iter().zip(&mut self.tools) {
                if !admits_runtime(tool, &row.runtime) {
                    continue;
                }
                if let (Some((board, place)), Some(items)) = (&on_board, &mut period.work_items) {
                    if counted {
                        items.add(board, place, &fact);
                    }
                    if let (Some(board), Place::Item(item)) = (lifetime, place) {
                        items.lifetime.add(board.loaded, *item, &fact);
                    }
                }
                if counted {
                    period.partial.add(&moment, &fact, named);
                }
            }
        }
        if asked.keep {
            self.kept.push(turn);
        }
    }

    fn merged(slices: Vec<Self>) -> Result<Self, UsageFailure> {
        let bounds = slices.first().and_then(|slice| slice.bounds);
        let mut span = None;
        let mut kept = Vec::new();
        let mut tools = Vec::with_capacity(slices.len());
        for slice in slices {
            span = joined(span, slice.span);
            kept.extend(slice.kept);
            tools.push(slice.tools);
        }
        Ok(Self {
            bounds,
            span,
            tools: merged_by_tool(tools)?,
            kept,
        })
    }
}

impl ToolPeriod {
    // The total holds every Turn the other figures and the board's lines do; a lifetime tally can also
    // hold one outside the bounds.
    fn exact(&self) -> bool {
        self.partial.total.exact()
            && self
                .work_items
                .as_ref()
                .is_none_or(|items| items.lifetime.exact())
    }
}

// The slices' answers for each tool merged in store order, each tool on its own thread.
fn merged_by_tool<T: Merge + Send>(slices: Vec<Vec<T>>) -> Result<Vec<T>, UsageFailure> {
    let mut by_tool: Vec<Vec<T>> = Vec::new();
    for slice in slices {
        by_tool.resize_with(slice.len(), Vec::new);
        for (tool, answer) in by_tool.iter_mut().zip(slice) {
            tool.push(answer);
        }
    }
    in_parallel(by_tool, |slices| {
        slices
            .into_iter()
            .reduce(|mut merged, later| {
                merged.merge(later);
                merged
            })
            .expect("a read in slices has at least two")
    })
}

// Adds what later Turns came to, as if each had been added here in turn. A type is taken apart field by
// field, so one added to it cannot be left out of the merge.
trait Merge {
    fn merge(&mut self, later: Self);
}

impl Merge for HashSet<String> {
    fn merge(&mut self, later: Self) {
        self.extend(later);
    }
}

// Distinct values in the order they first arrived.
impl Merge for Vec<String> {
    fn merge(&mut self, later: Self) {
        for value in later {
            if !self.contains(&value) {
                self.push(value);
            }
        }
    }
}

impl<T: Merge> Merge for Option<T> {
    fn merge(&mut self, later: Self) {
        match (self, later) {
            (Some(earlier), Some(later)) => earlier.merge(later),
            (earlier @ None, later) => *earlier = later,
            (Some(_), None) => {}
        }
    }
}

impl<K: Eq + Hash, V: Merge> Merge for HashMap<K, V> {
    fn merge(&mut self, later: Self) {
        for (key, value) in later {
            match self.entry(key) {
                Entry::Occupied(mut earlier) => earlier.get_mut().merge(value),
                Entry::Vacant(vacant) => {
                    vacant.insert(value);
                }
            }
        }
    }
}

impl<K: Clone + Eq + Hash, V: Merge> Merge for Groups<K, V> {
    fn merge(&mut self, later: Self) {
        for (key, value) in later.entries {
            match self.positions.get(&key) {
                Some(&position) => self.entries[position].1.merge(value),
                None => {
                    self.push(key, value);
                }
            }
        }
    }
}

impl Merge for Cost {
    fn merge(&mut self, later: Self) {
        let Self {
            nanodollars,
            approximate,
        } = later;
        self.nanodollars += nanodollars;
        // Not the store-order sum, which `Tally::exact` then asks for.
        if let Some(dollars) = approximate {
            self.add(None, dollars);
        }
    }
}

impl Merge for CostByClass {
    fn merge(&mut self, later: Self) {
        let Self {
            input,
            cache_read,
            cache_write,
            output,
        } = later;
        self.input.merge(input);
        self.cache_read.merge(cache_read);
        self.cache_write.merge(cache_write);
        self.output.merge(output);
    }
}

impl Merge for Tokens {
    fn merge(&mut self, later: Self) {
        let Self {
            input,
            cache_read,
            cache_write_5m,
            cache_write_1h,
            cache_write,
            output,
            thinking,
        } = later;
        self.input += input;
        self.cache_read += cache_read;
        self.cache_write_5m += cache_write_5m;
        self.cache_write_1h += cache_write_1h;
        self.cache_write += cache_write;
        self.output += output;
        self.thinking += thinking;
    }
}

impl Merge for Unpriced {
    fn merge(&mut self, later: Self) {
        let Self {
            count,
            reasons:
                UnpricedReasons {
                    unknown_model,
                    before_first_epoch,
                    before_first_mapping,
                    cache_write_ttl_unknown,
                    unknown_runtime,
                    long_context_unknown,
                },
        } = later;
        self.count += count;
        let reasons = &mut self.reasons;
        reasons.unknown_model += unknown_model;
        reasons.before_first_epoch += before_first_epoch;
        reasons.before_first_mapping += before_first_mapping;
        reasons.cache_write_ttl_unknown += cache_write_ttl_unknown;
        reasons.unknown_runtime += unknown_runtime;
        reasons.long_context_unknown += long_context_unknown;
    }
}

impl Merge for Tally {
    fn merge(&mut self, later: Self) {
        let Self {
            turns,
            cost,
            cost_by_class,
            tokens,
            thinking_reported,
            unreported_cache,
            charges_unlogged,
            long_context,
            cache_write_unreported,
            codex_cache_write_unreported,
            antigravity_cache_write_unreported,
            output_unrecorded,
            output_recovered,
            output_unchecked,
            unpriced,
            sessions,
            working_directories,
        } = later;
        self.turns += turns;
        self.cost.merge(cost);
        self.cost_by_class.merge(cost_by_class);
        self.tokens.merge(tokens);
        self.thinking_reported += thinking_reported;
        self.unreported_cache += unreported_cache;
        self.charges_unlogged += charges_unlogged;
        self.long_context += long_context;
        self.cache_write_unreported += cache_write_unreported;
        self.codex_cache_write_unreported += codex_cache_write_unreported;
        self.antigravity_cache_write_unreported += antigravity_cache_write_unreported;
        self.output_unrecorded += output_unrecorded;
        self.output_recovered += output_recovered;
        self.output_unchecked += output_unchecked;
        self.unpriced.merge(unpriced);
        self.sessions.merge(sessions);
        self.working_directories.merge(working_directories);
    }
}

impl Merge for ToolCost {
    fn merge(&mut self, later: Self) {
        let Self {
            priced_turns,
            total_cost,
            named_cost,
        } = later;
        self.priced_turns += priced_turns;
        self.total_cost.merge(total_cost);
        self.named_cost.merge(named_cost);
    }
}

impl Merge for Exact {
    fn merge(&mut self, later: Self) {
        self.0 += later.0;
    }
}

impl Merge for ComparisonCost {
    fn merge(&mut self, later: Self) {
        let Self {
            total,
            by_repository,
        } = later;
        // A total one Turn left unavailable stays so.
        self.total = match (self.total.take(), total) {
            (Some(Exact(earlier)), Some(Exact(later))) => Some(Exact(earlier + later)),
            _ => None,
        };
        self.by_repository.merge(by_repository);
    }
}

impl Merge for Session {
    fn merge(&mut self, later: Self) {
        let Self {
            tally,
            runtimes,
            repositories,
            first_ms,
            work_items,
        } = later;
        self.tally.merge(tally);
        self.runtimes.merge(runtimes);
        self.repositories.extend(repositories);
        self.first_ms = self.first_ms.min(first_ms);
        self.work_items.merge(work_items);
    }
}

impl Merge for Partial {
    fn merge(&mut self, later: Self) {
        let Self {
            total,
            by_day,
            by_day_tool,
            by_week,
            by_month,
            by_model,
            by_repository,
            by_thread,
            by_agent_type,
            by_start_type,
            sessions,
            by_weekday_hour,
            by_tool_work_item_cost,
            comparison_cost,
        } = later;
        self.total.merge(total);
        self.by_day.merge(by_day);
        self.by_day_tool.merge(by_day_tool);
        self.by_week.merge(by_week);
        self.by_month.merge(by_month);
        self.by_model.merge(by_model);
        self.by_repository.merge(by_repository);
        self.by_thread.merge(by_thread);
        self.by_agent_type.merge(by_agent_type);
        self.by_start_type.merge(by_start_type);
        self.sessions.merge(sessions);
        let hours = self.by_weekday_hour.iter_mut().flatten();
        for (turns, later) in hours.zip(by_weekday_hour.into_iter().flatten()) {
            *turns += later;
        }
        self.by_tool_work_item_cost.merge(by_tool_work_item_cost);
        self.comparison_cost.merge(comparison_cost);
    }
}

impl Merge for ToolPeriod {
    fn merge(&mut self, later: Self) {
        let Self {
            partial,
            branches,
            work_items,
        } = later;
        self.partial.merge(partial);
        self.branches.merge(branches);
        self.work_items.merge(work_items);
    }
}

impl Merge for Lines {
    fn merge(&mut self, later: Self) {
        let Self {
            work_items,
            not_delivered,
            other_repositories,
            by_other_repository,
            no_work_item,
        } = later;
        self.work_items.merge(work_items);
        self.not_delivered.merge(not_delivered);
        self.other_repositories.merge(other_repositories);
        self.by_other_repository.merge(by_other_repository);
        self.no_work_item.merge(no_work_item);
    }
}

impl Merge for ItemTallies {
    fn merge(&mut self, later: Self) {
        let Self {
            per_item,
            matched_item_tools,
        } = later;
        self.per_item.merge(per_item);
        self.matched_item_tools.merge(matched_item_tools);
    }
}

impl Merge for Lifetime {
    fn merge(&mut self, later: Self) {
        let Self { all, selected } = later;
        self.all.merge(all);
        self.selected.merge(selected);
    }
}

impl Merge for ParentTally {
    fn merge(&mut self, later: Self) {
        let Self {
            matched_children,
            tally,
            matched,
        } = later;
        self.matched.extend(matched);
        // The later slice's count can repeat children this one already matched.
        self.matched_children = matched_children.map(|_| self.matched.len());
        self.tally.merge(tally);
    }
}

impl Merge for WorkItems {
    fn merge(&mut self, later: Self) {
        let Self {
            lines,
            lifetime,
            joined: _, // set once the lifetime tallies are whole
            parents,
        } = later;
        self.lines.merge(lines);
        self.lifetime.merge(lifetime);
        for (parent, later) in self.parents.iter_mut().zip(parents) {
            parent.merge(later);
        }
    }
}

// The Turns the view's figures count for `query`, in read order: the selected Turns on the range's
// local dates.
pub(super) fn selected_rows(
    conn: &Connection,
    query: &UsageQuery,
) -> Result<Vec<UsageRow>, UsageFailure> {
    let tool = query.runtime.as_deref();
    let (span, turns) = fold(
        conn,
        &Scan::of(&query.range),
        || (None, Vec::new()),
        |(span, turns), turn| {
            *span = joined(*span, Some((turn.instant, turn.instant)));
            if query.selects_location(&turn.row) && admits_runtime(tool, &turn.row.runtime) {
                turns.push(turn);
            }
        },
        |slices| {
            let mut merged = (None, Vec::new());
            for (span, turns) in slices {
                merged.0 = joined(merged.0, span);
                merged.1.extend(turns);
            }
            Ok(merged)
        },
        // No figure is added up.
        |_| true,
        &AtomicBool::new(false),
    )?;
    let bounds = bounds_of(query, &query.range, span);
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

fn day_count(bounds: Option<(i64, i64)>) -> i64 {
    bounds.map_or(0, |(start, end)| end - start + 1)
}

// An instant on the selection's local clock.
struct Moment {
    instant: i64,
    local_ms: i64,
    day: i64,
    date: CalendarDate,
}

impl Moment {
    fn of(zone: &Zone, instant: i64) -> Self {
        let local_ms = zone.local_ms(instant);
        let day = local_ms.div_euclid(DAY_MS);
        Self {
            instant,
            local_ms,
            day,
            date: calendar_date(day),
        }
    }
}

// One tool's figures as its Turns are added, before the days are laid out and the sessions ranked.
struct Partial {
    total: Tally,
    by_day: HashMap<i64, Tally>,
    by_day_tool: Option<HashMap<i64, HashMap<String, Tally>>>,
    by_week: Groups<Day>,
    by_month: Groups<Day>,
    by_model: Groups<String>,
    by_repository: Groups<Option<String>>,
    by_thread: Groups<&'static str>,
    by_agent_type: Groups<Option<String>>,
    by_start_type: Groups<StartType>,
    sessions: Groups<String, Session>,
    by_weekday_hour: [[u64; 24]; 7],
    by_tool_work_item_cost: Groups<String, ToolCost>,
    comparison_cost: Option<ComparisonCost>,
}

impl Partial {
    fn new(comparison_cost: bool, by_day_tool: bool) -> Self {
        Self {
            total: Tally::default(),
            by_day: HashMap::new(),
            by_day_tool: by_day_tool.then(HashMap::new),
            by_week: Groups::default(),
            by_month: Groups::default(),
            by_model: Groups::default(),
            by_repository: Groups::default(),
            by_thread: Groups::default(),
            by_agent_type: Groups::default(),
            by_start_type: Groups::default(),
            sessions: Groups::default(),
            by_weekday_hour: [[0; 24]; 7],
            by_tool_work_item_cost: Groups::default(),
            comparison_cost: comparison_cost.then(|| ComparisonCost {
                total: Some(Exact(0)),
                by_repository: Groups::default(),
            }),
        }
    }

    // `work_item` is the one the Turn names.
    fn add(&mut self, moment: &Moment, fact: &Fact<'_>, work_item: Option<&str>) {
        let row = fact.row;
        let Moment { day, date, .. } = *moment;
        if let (Some(comparison), TurnPrice::Priced(priced)) =
            (&mut self.comparison_cost, &fact.price)
        {
            match priced.exact.map(|exact| exact.total()) {
                None => comparison.total = None,
                Some(amount) => {
                    if let Some(total) = &mut comparison.total {
                        total.0 += amount;
                    }
                    comparison.by_repository.entry(&row.repository).0 += amount;
                }
            }
        }
        self.total.add(fact);
        let tool = self.by_tool_work_item_cost.entry(&row.runtime);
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
        self.by_day.entry(day).or_default().add(fact);
        if let Some(by_day_tool) = &mut self.by_day_tool {
            by_day_tool
                .entry(day)
                .or_default()
                .entry(row.runtime.clone())
                .or_default()
                .add(fact);
        }
        self.by_week.entry(&Day(day - (weekday + 6) % 7)).add(fact);
        self.by_month
            .entry(&Day(days_from_civil(
                i64::from(date.year),
                i64::from(date.month),
                1,
            )))
            .add(fact);
        self.by_model.entry(&row.model).add(fact);
        self.by_repository.entry(&row.repository).add(fact);
        let thread = match row.thread {
            Thread::Main => "main",
            Thread::Subagent => "subagent",
        };
        self.by_thread.entry(&thread).add(fact);
        if row.thread == Thread::Subagent {
            self.by_agent_type.entry(&row.agent_type).add(fact);
        }
        let session = self.sessions.entry_or(&row.session_id, || Session {
            tally: Tally::default(),
            runtimes: HashSet::new(),
            repositories: HashSet::new(),
            first_ms: moment.instant,
            work_items: Vec::new(),
        });
        session.tally.add(fact);
        if !session.runtimes.contains(&row.runtime) {
            session.runtimes.insert(row.runtime.clone());
        }
        if !session.repositories.contains(&row.repository) {
            session.repositories.insert(row.repository.clone());
        }
        session.first_ms = session.first_ms.min(moment.instant);
        if let Some(work_item) = work_item {
            if !session.work_items.iter().any(|held| held == work_item) {
                session.work_items.push(work_item.to_string());
            }
        }
        self.by_start_type
            .entry(&row.start_type.unwrap_or(StartType::Unattributed))
            .add(fact);
        let hour = moment.local_ms.rem_euclid(DAY_MS) / HOUR_MS;
        self.by_weekday_hour[weekday as usize][hour as usize] += 1;
    }
}

// The period's figures between the first and last local dates of `bounds`, its ranked sessions cut to
// the query's limit, filling `breakdowns` when they are asked for.
fn figures(
    query: &UsageQuery,
    bounds: Option<(i64, i64)>,
    partial: Partial,
    breakdowns: Option<&mut Breakdowns>,
) -> Figures {
    let day_count = day_count(bounds);
    let Partial {
        total,
        mut by_day,
        by_day_tool,
        by_week,
        by_month,
        by_model,
        by_repository,
        by_thread,
        by_agent_type,
        by_start_type,
        sessions,
        by_weekday_hour,
        by_tool_work_item_cost,
        comparison_cost,
    } = partial;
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
        sessions: Sessions::ranked(sessions, query.session_limit),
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
        by_model.entry(&row.model).add(&fact);
        by_work_item.entry(&named_work_item(row)).add(&fact);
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
    let turns: i64 = conn
        .query_row("SELECT count(*) FROM turns", [], |row| row.get(0))
        .map_err(store_error)?;
    let runtimes = distinct(conn, "runtime")?;
    // The page reads a blank repository as unrecorded.
    let (blanks, repositories): (HashSet<String>, HashSet<String>) = distinct(conn, "repository")?
        .into_iter()
        .partition(|repository| blank(repository));
    let unrecorded: bool = conn
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM turns WHERE repository IS NULL)",
            [],
            |row| row.get(0),
        )
        .map_err(store_error)?;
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
        unattributed_repository: unrecorded || !blanks.is_empty(),
    })
}

// The distinct values of a `turns` column that leads an index, nulls left out. Each step seeks the next
// greater value, so it reads one entry a value and not one a Turn.
fn distinct(conn: &Connection, column: &str) -> Result<HashSet<String>, UsageFailure> {
    conn.prepare(&format!(
        "WITH RECURSIVE found(value) AS (
            SELECT min({column}) FROM turns
            UNION ALL
            SELECT (SELECT min({column}) FROM turns WHERE {column} > value)
            FROM found WHERE value IS NOT NULL
        )
        SELECT value FROM found WHERE value IS NOT NULL"
    ))
    .and_then(|mut statement| statement.query_map([], |row| row.get(0))?.collect())
    .map_err(store_error)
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
                    .entry_or(&pull_request.id, || Linked::new(pull_request))
                    .add(&fact);
                scoped.matched += 1;
            }
            Err(reason) => {
                scoped
                    .unlinked
                    .entry_or(&key, || Unlinked {
                        branch: turn.row.branch.clone(),
                        reason,
                        tally: Tally::default(),
                    })
                    .tally
                    .add(&fact);
                scoped.unlinked_by_reason.entry(&reason).add(&fact);
            }
        }
        if include_flows && attribution.read.is_some() {
            let outcome = match linked {
                Ok(_) => "matched",
                Err(DEFAULT_BRANCH_WORK) => "default-branch",
                Err(NO_MATCHING_PR) => "unlinked-branch",
                Err(_) => OTHER_UNLINKED,
            };
            let flow = scoped.flows.entry(&turn.row.runtime).entry(&outcome);
            flow.total.add(&fact);
            flow.groups.entry(&key).add(&fact);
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
    stop: &AtomicBool,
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
            read_turns(
                conn,
                &scan.sql(),
                scan.values(),
                |turn| {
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
                },
                stop,
            )?;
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
    fn add(&mut self, index: usize, item: &WorkItem, fact: &Fact<'_>) {
        self.per_item.entry(&item.key).add(fact);
        let tools = self.matched_item_tools.entry(&index);
        if !tools.contains(&fact.row.runtime) {
            tools.push(fact.row.runtime.clone());
        }
    }
}

// The cohort items' tallies over every Turn and, when a start type is selected, over its Turns alone.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Lifetime {
    #[serde(flatten)]
    all: ItemTallies,
    selected: Option<ItemTallies>,
}

impl Lifetime {
    fn new(loaded: &WorkItemFields) -> Self {
        Self {
            all: ItemTallies::default(),
            selected: loaded.start_type.map(|_| ItemTallies::default()),
        }
    }

    // Counts a Turn of `item` while the item is in the cohort.
    fn add(&mut self, loaded: &WorkItemFields, item: usize, fact: &Fact<'_>) {
        let work_item = &loaded.items[item];
        if !work_item.in_cohort {
            return;
        }
        self.all.add(item, work_item, fact);
        if let Some(tallies) = &mut self.selected {
            if Some(fact.row.start_type.unwrap_or(StartType::Unattributed)) == loaded.start_type {
                tallies.add(item, work_item, fact);
            }
        }
    }

    // `all` holds every Turn `selected` does.
    fn exact(&self) -> bool {
        self.all
            .per_item
            .entries
            .iter()
            .all(|(_, tally)| tally.exact())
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

// The selected Turns joined to the loaded work items. Lines and parents come from the range; the
// cohort items' tallies span every date.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkItems {
    lines: Lines,
    #[serde(flatten)]
    lifetime: Lifetime,
    joined: usize,
    parents: Vec<ParentTally>,
}

impl WorkItems {
    fn add(&mut self, board: &Board<'_>, place: &Place, fact: &Fact<'_>) {
        let Self { lines, parents, .. } = self;
        match place {
            Place::Item(item) => {
                if let Some(&parent) = board.child_parents.get(item) {
                    let parent = &mut parents[parent];
                    if let Some(tally) = &mut parent.tally {
                        tally.add(fact);
                    }
                    parent.matched.insert(*item);
                    parent.matched_children = Some(parent.matched.len());
                }
                lines.work_items.add(fact);
                if !board.loaded.items[*item].delivered {
                    lines.not_delivered.add(fact);
                }
            }
            Place::OtherRepository => {
                lines.other_repositories.add(fact);
                lines
                    .by_other_repository
                    .entry(&fact.row.repository)
                    .add(fact);
            }
            Place::NoWorkItem => lines.no_work_item.add(fact),
        }
    }
}

// Where a selected Turn's line is on the board: a loaded item by index, or none of them.
enum Place {
    Item(usize),
    OtherRepository,
    NoWorkItem,
}

// The loaded work items, indexed for the Turns that name them.
struct Board<'q> {
    loaded: &'q WorkItemFields,
    by_ref: HashMap<&'q str, usize>,
    child_parents: HashMap<usize, usize>,
    names_cohort: bool,
    // All reads every Turn once, and that read also makes the lifetime tallies.
    lifetime_with_period: bool,
}

impl<'q> Board<'q> {
    fn new(loaded: &'q WorkItemFields, range: &DateRange) -> Self {
        let names_cohort = loaded
            .refs
            .iter()
            .any(|(_, item)| loaded.items[*item].in_cohort);
        Self {
            loaded,
            by_ref: loaded
                .refs
                .iter()
                .map(|(reference, item)| (reference.as_str(), *item))
                .collect(),
            // A child in two groups counts toward the later one.
            child_parents: loaded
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
                .collect(),
            names_cohort,
            lifetime_with_period: names_cohort && matches!(range, DateRange::All),
        }
    }

    // A range's cohort items need a read of their own, made only when some Turn reference names one.
    fn needs_lifetime_read(&self) -> bool {
        self.names_cohort && !self.lifetime_with_period
    }

    fn start(&self) -> WorkItems {
        WorkItems {
            lines: Lines::default(),
            lifetime: Lifetime::new(self.loaded),
            joined: 0,
            parents: self
                .loaded
                .parents
                .iter()
                .map(|group| ParentTally {
                    matched_children: group.children.as_ref().map(|_| 0),
                    tally: group.children.as_ref().map(|_| Tally::default()),
                    matched: HashSet::new(),
                })
                .collect(),
        }
    }

    // `reference` is the Turn's in the board's own source.
    fn place(&self, row: &UsageRow, reference: Option<&str>) -> Place {
        let item = reference.and_then(|reference| self.by_ref.get(reference));
        match item {
            Some(&item) => Place::Item(item),
            None if self.loaded.source == WorkItemSource::Jira
                || row.repository.as_ref().is_none_or(|repository| {
                    !self
                        .loaded
                        .project_repositories
                        .contains(&repository.to_lowercase())
                }) =>
            {
                Place::OtherRepository
            }
            None => Place::NoWorkItem,
        }
    }
}

// Each tool's lifetime tallies, read through the narrowest index the filters allow.
fn lifetimes(
    conn: &Connection,
    query: &UsageQuery,
    board: &Board<'_>,
    tools: &[Option<&str>],
    stop: &AtomicBool,
) -> Result<Vec<Lifetime>, UsageFailure> {
    let scan = match (&query.repository, &query.branch) {
        (Filter::Value { value: repository }, Filter::Value { value: branch }) => Scan::Branch {
            repository: repository.clone(),
            branch: branch.clone(),
        },
        (Filter::Value { value: repository }, _) => Scan::Repository {
            repository: repository.clone(),
        },
        _ => Scan::Every,
    };
    let loaded = board.loaded;
    let cohort_item = |row: &UsageRow| {
        let reference = match loaded.source {
            WorkItemSource::Github => work_item_ref(row),
            WorkItemSource::Jira => jira_work_item_ref(row),
        }?;
        let item = board.by_ref.get(reference.as_str()).copied()?;
        loaded.items[item].in_cohort.then_some(item)
    };
    fold(
        conn,
        &scan,
        || tools.iter().map(|_| Lifetime::new(loaded)).collect(),
        |lifetimes: &mut Vec<Lifetime>, turn| {
            let row = &turn.row;
            if !query.selects_location(row) {
                return;
            }
            let Some(item) = cohort_item(row) else {
                return;
            };
            let fact = Fact::on(row, calendar_date(query.zone.day(turn.instant)));
            for (&tool, lifetime) in tools.iter().zip(lifetimes) {
                if admits_runtime(tool, &row.runtime) {
                    lifetime.add(loaded, item, &fact);
                }
            }
        },
        merged_by_tool,
        |lifetimes| lifetimes.iter().all(Lifetime::exact),
        stop,
    )
}

#[cfg(test)]
mod tests;
