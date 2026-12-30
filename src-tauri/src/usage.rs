// The content-free Usage store holds Turns with token counts and independent Codex weekly allowance
// readings, read from the transcripts and session logs on this machine. A record can never carry
// conversation text: each line is deserialised into `TranscriptLine`, which names only the keys
// the store needs, so `message.content`, tool input and `toolUseResult` are skipped by the parser
// and never held.
//
// The read set, under the Claude Code root (`~/.claude`, or `CLAUDE_CONFIG_DIR`):
//   projects/<project>/<uuid>.jsonl                             a session
//   projects/<project>/<uuid>/subagents/agent-<hex>.jsonl       a subagent that session ran
//   projects/<project>/<uuid>/subagents/agent-<hex>.meta.json   whose `agentType` names it
//   projects/<project>/<uuid>/subagents/workflows/wf_<id>/agent-<hex>.jsonl   and .meta.json:
//                                                               a subagent a workflow ran
//
// The Codex read set, under the Codex root (`~/.codex`, or `CODEX_HOME`):
//   sessions/**/rollout-<timestamp>-<thread id>.jsonl           a thread, filed by date
//   archived_sessions/rollout-<timestamp>-<thread id>.jsonl     an archived thread
// A rollout line is deserialised first for its `type` alone, then again into the one payload
// shape that type needs, so a response item's content is passed over in the same way.
//
// The Antigravity read set, under `~/.gemini/antigravity-cli`, never through a link:
//   brain/<uuid>/.system_generated/logs/transcript.jsonl       a conversation, whose
//                                                               PLANNER_RESPONSE lines are Turns
//   conversation_summaries.db                                   only conversation_id,
//                                                               workspace_uris and
//                                                               parent_conversation_id, queried
//                                                               on a read-only copy in memory
//
// Each row states the rule that attributed it to a repository: `remote` (the origin of the git
// repository holding its working directory), `heuristic` (the folder is gone or holds no
// repository, and its name matches a folder `remote` resolved), or `unattributed`.
//
// The store is `usage.sqlite3` in the app data folder (see `database`), which also records each
// transcript's size, modification time and turn ids, plus Claude Code session ids. A first open
// migrates an earlier `usage.jsonl` and `usage-index.json` into it and leaves both unchanged.
// `usage_regenerate` re-reads transcripts whose record changed and those that share a turn or
// Claude Code session with them. Re-read Turns replace their earlier rows, while distinct allowance
// readings accumulate. Both stay in the store after the logs are gone. `usage_export` writes the
// store in the usage file's format.

mod antigravity;
mod claude_code;
mod codex;
mod commands;
mod database;
mod delete;
mod discovery;
mod export;
mod failure;
mod merge;
#[cfg_attr(
    not(test),
    expect(
        dead_code,
        reason = "no caller reads a priced Turn's output_unrecorded yet"
    )
)]
mod prices;
mod regenerate;
mod repositories;
mod store;
mod summary;
#[cfg(test)]
mod test_support;
mod view_readable;

#[cfg(test)]
mod price_caller_tests {
    use super::prices::{price_turn, CalendarDate, TurnPrice, TurnTokens};

    fn close(actual: f64, expected: f64) -> bool {
        (actual - expected).abs() <= 1e-12
    }

    #[test]
    fn a_caller_outside_the_price_module_builds_a_turn_and_reads_its_price() {
        let date = CalendarDate {
            year: 2026,
            month: 9,
            day: 10,
        };
        let tokens = TurnTokens {
            input: 1000,
            output: Some(500),
            cache_read: Some(10000),
            cache_write_5m: Some(2000),
            cache_write_1h: Some(0),
            cache_write_unclassified: None,
        };

        let price = match price_turn("claude-code", "claude-opus-5", date, &tokens) {
            TurnPrice::Priced(price) => price,
            TurnPrice::Unpriced(reason) => panic!(
                "the Turn was unpriced: {}",
                serde_json::to_string(&reason).expect("a reason serialises")
            ),
        };

        // Expected values are `js` of Turn 0 in fixtures/usage_price_conformance.json, which the
        // JavaScript engine computed from these same inputs.
        assert!(close(price.cost, 0.035), "cost {}", price.cost);
        assert!(close(price.by_class.input, 0.005));
        assert!(close(price.by_class.cache_read, 0.005));
        assert!(close(price.by_class.cache_write, 0.0125));
        assert!(close(price.by_class.output, 0.0125));
        // Each class is its own count x rate in billionths of a dollar: 1,000 x 5,000; 10,000 x 500;
        // 2,000 x 6,250; 500 x 25,000.
        let exact = price.exact.expect("every rate is on the exact scale");
        assert_eq!(exact.input, 5_000_000);
        assert_eq!(exact.cache_read, 5_000_000);
        assert_eq!(exact.cache_write, 12_500_000);
        assert_eq!(exact.output, 12_500_000);
        assert_eq!(exact.total(), 35_000_000);
        assert_eq!(price.long_context, None);
        assert!(!price.unreported_cache);
        assert!(!price.output_unrecorded);
        assert!(!price.charges_unlogged);
    }
}

pub use commands::*;
pub(crate) use database::{deletion_in_force, recording, store_ready, RecordingState};
#[cfg(test)]
pub(crate) use delete::{delete_usage_data, delete_usage_data_with};
#[cfg(test)]
pub(crate) use test_support::ready_store;
pub(crate) use view_readable::MAX_VIEW_COUNT;

use std::sync::{Mutex, RwLock, TryLockError, TryLockResult};
use std::{cmp::Ordering, io};

use failure::UsageFailure;
use repositories::{valid_jira_key, valid_work_item_number, valid_work_item_scope, RepositoryRule};
use serde::de::value::StringDeserializer;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::value::RawValue;
use view_readable::is_rfc3339_date_time;

const RUNTIME_CLAUDE_CODE: &str = "claude-code";
const RUNTIME_CODEX: &str = "codex";
const RUNTIME_ANTIGRAVITY: &str = "antigravity";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum RowKind {
    Turn,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Thread {
    Main,
    Subagent,
}

// Where a row's output count came from.
#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum OutputSource {
    Transcript,
    Telemetry,
}

#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum StartType {
    DesktopApp,
    Launcher,
    Terminal,
    Unattributed,
}

impl StartType {
    fn deserialize_optional<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        Option::<String>::deserialize(deserializer)?
            .map(|value| Self::deserialize(StringDeserializer::<D::Error>::new(value)))
            .transpose()
    }

    fn reconcile(self, other: Self) -> Self {
        if self == other {
            self
        } else {
            Self::Unattributed
        }
    }
}

#[derive(Clone, PartialEq)]
enum CodexWorkItem {
    Named(String),
    Unattributed,
    Replay,
}

impl CodexWorkItem {
    fn parse(value: String) -> Option<Self> {
        let valid = if let Some(key) = value.strip_prefix("jira:") {
            valid_jira_key(key)
        } else if let Some((scope, number)) = value.split_once('#') {
            valid_work_item_scope(scope) && valid_work_item_number(number)
        } else {
            return (value == "unattributed").then_some(Self::Unattributed);
        };
        valid.then_some(Self::Named(value))
    }

    fn as_str(&self) -> &str {
        match self {
            Self::Named(value) => value,
            Self::Unattributed | Self::Replay => "unattributed",
        }
    }

    fn deserialize_optional<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        Self::parse(String::deserialize(deserializer)?)
            .map(Some)
            .ok_or_else(|| D::Error::custom("invalid Codex work item"))
    }
}

impl Serialize for CodexWorkItem {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

// One line of the usage file. Field order is the file's key order. Unreported counts are null
// and start type is omitted when there is no evidence. A stored row reads back into the same struct.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageRow {
    kind: RowKind,
    runtime: String,
    turn_id: String,
    session_id: String,
    timestamp: String,
    model: String,
    input_tokens: u64,
    output_tokens: u64,
    // Whether `output_tokens` is the reply's final count; false marks a placeholder, and null a
    // row an earlier reader wrote before this was checked.
    output_recorded: Option<bool>,
    output_source: Option<OutputSource>,
    cache_read_tokens: Option<u64>,
    cache_write_5m_tokens: Option<u64>,
    cache_write_1h_tokens: Option<u64>,
    // The TTL-less cache write another runtime reports; a Claude Code row carries the TTL split.
    cache_write_tokens: Option<u64>,
    thinking_tokens: Option<u64>,
    thread: Thread,
    agent_type: Option<String>,
    working_directory: String,
    branch: Option<String>,
    repository: Option<String>,
    repository_rule: RepositoryRule,
    #[serde(
        default,
        deserialize_with = "StartType::deserialize_optional",
        skip_serializing_if = "Option::is_none"
    )]
    start_type: Option<StartType>,
    #[serde(
        default,
        deserialize_with = "CodexWorkItem::deserialize_optional",
        skip_serializing_if = "Option::is_none"
    )]
    codex_work_item: Option<CodexWorkItem>,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
enum AllowanceKind {
    #[serde(rename = "weeklyAllowance")]
    WeeklyAllowance,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum AllowanceRuntime {
    Codex,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct WeeklyAllowance {
    kind: AllowanceKind,
    runtime: AllowanceRuntime,
    #[serde(deserialize_with = "WeeklyAllowance::deserialize_timestamp")]
    timestamp: String,
    #[serde(deserialize_with = "WeeklyAllowance::deserialize_percent")]
    used_percent: f64,
    #[serde(deserialize_with = "WeeklyAllowance::deserialize_reset")]
    resets_at_seconds: Option<u64>,
}

impl WeeklyAllowance {
    fn new(timestamp: &str, used_percent: &RawValue, resets_at: Option<&RawValue>) -> Option<Self> {
        Some(Self {
            kind: AllowanceKind::WeeklyAllowance,
            runtime: AllowanceRuntime::Codex,
            timestamp: Self::valid_timestamp(timestamp)?.to_owned(),
            used_percent: Self::valid_percent(used_percent)?,
            resets_at_seconds: Self::valid_reset(resets_at)?,
        })
    }

    fn valid_timestamp(timestamp: &str) -> Option<&str> {
        // Valid timestamps are ASCII without JSON escapes. Reserve space for the other fields.
        const ALLOWANCE_ROW_OVERHEAD_BYTES: usize = 256;
        (timestamp.len() <= store::USAGE_LINE_MAX_BYTES - ALLOWANCE_ROW_OVERHEAD_BYTES
            && is_rfc3339_date_time(timestamp))
        .then_some(timestamp)
    }

    fn valid_percent(raw: &RawValue) -> Option<f64> {
        // Parse the decimal directly so Rust and JavaScript round the same persisted value.
        let percent = raw.get().parse::<f64>().ok()?;
        (0.0..=MAX_VIEW_COUNT as f64)
            .contains(&percent)
            .then_some(percent + 0.0)
    }

    fn valid_reset(raw: Option<&RawValue>) -> Option<Option<u64>> {
        // End of UTC year 9999. The limit also catches current epoch milliseconds.
        const MAX_RESET_SECONDS: f64 = 253_402_300_799.0;
        let Some(raw) = raw else {
            return Some(None);
        };
        let seconds = raw.get().parse::<f64>().ok()?;
        (seconds.fract() == 0.0 && (1.0..=MAX_RESET_SECONDS).contains(&seconds))
            .then_some(Some(seconds as u64))
    }

    fn deserialize_timestamp<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        let timestamp = String::deserialize(d)?;
        Self::valid_timestamp(&timestamp)
            .map(|_| ())
            .ok_or_else(|| D::Error::custom("invalid allowance timestamp"))?;
        Ok(timestamp)
    }

    fn deserialize_percent<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
        let raw = Box::<RawValue>::deserialize(d)?;
        Self::valid_percent(&raw).ok_or_else(|| D::Error::custom("invalid allowance percentage"))
    }

    fn deserialize_reset<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
        let raw = Option::<Box<RawValue>>::deserialize(d)?;
        Self::valid_reset(raw.as_deref()).ok_or_else(|| D::Error::custom("invalid allowance reset"))
    }
}

impl Eq for WeeklyAllowance {}

impl PartialOrd for WeeklyAllowance {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for WeeklyAllowance {
    fn cmp(&self, other: &Self) -> Ordering {
        // Kind and runtime each have one possible value. Percentage is finite with a single zero.
        self.timestamp
            .cmp(&other.timestamp)
            .then_with(|| self.used_percent.total_cmp(&other.used_percent))
            .then_with(|| self.resets_at_seconds.cmp(&other.resets_at_seconds))
    }
}

// The runtime that wrote a file in the read set, which picks the reader that parses it.
#[derive(Clone, Copy)]
enum Source {
    ClaudeCode,
    Codex,
    Antigravity,
}

// One transcript's yield: the lines that looked like turns but could not be admitted, `skipped`
// (unparseable, non-integer usage, missing a field the row needs, or a row the Usage view would
// refuse), `unkeyed` (no requestId, for Codex no turn to key it by, for Antigravity no step index),
// and unreadable weekly allowance readings, along with the Turn and Claude Code session IDs it read.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptRead {
    skipped: u64,
    unkeyed: u64,
    #[serde(default, skip_serializing_if = "is_zero")]
    allowance_skipped: u64,
    turn_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    claude_session_ids: Vec<String>,
}

fn is_zero(count: &u64) -> bool {
    *count == 0
}

fn jsonl_lines(bytes: &[u8]) -> impl Iterator<Item = &[u8]> {
    bytes
        .split(|&byte| byte == b'\n')
        .filter(|line| !line.trim_ascii().is_empty())
}

// The store's locks. `writer` is held for the whole of a regenerate, export, Recording command or
// delete, so only one of them runs. A read shares `access`, which a delete and a migration hold
// exclusively, so a read answers beside a scan and never beside either of those. `writer` is always
// taken before `access`: a read releases `access` before it tries `writer`.
#[derive(Default)]
pub(crate) struct UsageLocks {
    writer: Mutex<()>,
    access: RwLock<()>,
}

fn single_flight<T>(
    lock: &Mutex<()>,
    run: impl FnOnce() -> Result<T, UsageFailure>,
) -> Result<T, UsageFailure> {
    let _running = held_or_busy(lock.try_lock())?;
    run()
}

fn held_or_busy<G>(attempt: TryLockResult<G>) -> Result<G, UsageFailure> {
    match attempt {
        Ok(guard) => Ok(guard),
        Err(TryLockError::WouldBlock) => Err(UsageFailure::Busy),
        // A run that panicked holds nothing a later run depends on.
        Err(TryLockError::Poisoned(poisoned)) => Ok(poisoned.into_inner()),
    }
}

fn io_error(error: io::Error) -> UsageFailure {
    UsageFailure::Io {
        error: format!("{:?}", error.kind()),
    }
}

// Tauri could not resolve the home or app data folder, or the blocking task panicked. Neither has
// an io::ErrorKind of its own.
fn tauri_error(_: tauri::Error) -> UsageFailure {
    UsageFailure::Io {
        error: "Other".to_string(),
    }
}
