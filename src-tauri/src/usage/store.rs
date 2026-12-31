use super::failure::UsageFailure;
use super::{
    OutputSource, TranscriptRead, UsageRow, WeeklyAllowance, RUNTIME_CLAUDE_CODE, RUNTIME_CODEX,
};

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::{fs, io};

use crate::json_lines::json_line;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

const TURN_ONLY_SCHEMA: u32 = 1;
const USAGE_FILE_SCHEMA: u32 = 2;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UsageHeader<'a> {
    kind: &'static str,
    schema: u32,
    display_name: Option<&'a str>,
}

// The usage file's header line. A Turn-only file still uses schema 1.
pub(super) fn usage_header(display_name: Option<&str>, has_allowance: bool) -> String {
    json_line(&UsageHeader {
        kind: "header",
        schema: if has_allowance {
            USAGE_FILE_SCHEMA
        } else {
            TURN_ONLY_SCHEMA
        },
        display_name,
    })
}

// The header, sorted Turns, then distinct allowance readings, as the store exports them.
#[cfg(test)]
pub(super) fn serialise_usage_store(
    display_name: Option<&str>,
    rows: &[UsageRow],
    allowance_readings: &BTreeSet<WeeklyAllowance>,
) -> String {
    let mut sorted: Vec<&UsageRow> = rows.iter().collect();
    sorted.sort_by_key(|&row| (&row.timestamp, &row.runtime, &row.turn_id));
    let mut file = usage_header(display_name, !allowance_readings.is_empty());
    for row in sorted {
        file.push_str(&json_line(row));
    }
    for reading in allowance_readings {
        file.push_str(&json_line(reading));
    }
    file
}

#[cfg(test)]
pub(super) fn serialise_usage_file(display_name: Option<&str>, rows: &[UsageRow]) -> String {
    serialise_usage_store(display_name, rows, &BTreeSet::new())
}

pub(crate) const USAGE_FILE: &str = "usage.jsonl";
// The cursor file the store replaced, read once when `usage.jsonl` is migrated and never written.
pub(super) const INDEX_FILE: &str = "usage-index.json";

// Raised when records need data an earlier reader could not collect, so the live logs backfill it.
pub(super) const INDEX_READER: u32 = 5;

// A transcript as it stood when last read, with what that read yielded: the rejected lines still
// count in the status, and the Turn and Claude Code session IDs link transcripts that need
// to be read together.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TranscriptCursor {
    pub(super) size: u64,
    pub(super) mtime_ms: u64,
    #[serde(flatten)]
    pub(super) read: TranscriptRead,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredHeader {
    kind: String,
    schema: u32,
    // Only a name is kept; any other value was never one the page showed.
    #[serde(default)]
    display_name: serde_json::Value,
}

// What a usage file's header holds: its schema, which decides how its lines read, and the name it
// shows.
pub(super) struct UsageFileHeader {
    pub(super) schema: u32,
    pub(super) display_name: Option<String>,
}

#[derive(Deserialize)]
struct StoredRecordKind<'a> {
    #[serde(borrow)]
    kind: Cow<'a, str>,
}

fn is_allowance_record(schema: u32, line: &[u8]) -> bool {
    schema == USAGE_FILE_SCHEMA
        && serde_json::from_slice::<StoredRecordKind>(line)
            .is_ok_and(|record| record.kind == "weeklyAllowance")
}

#[derive(Default)]
pub(super) struct UsageStore {
    pub(super) turns: BTreeMap<(String, String), UsageRow>,
    pub(super) allowance_readings: BTreeSet<WeeklyAllowance>,
}

// One record of a usage file after its header. A Turn is boxed: it is many times a reading's size.
pub(super) enum StoreLine {
    Turn(Box<UsageRow>),
    Allowance(WeeklyAllowance),
}

// The first non-empty line of a usage file. A newer schema is refused before its kind is judged.
pub(super) fn parse_store_header(line: &[u8]) -> Result<UsageFileHeader, UsageFailure> {
    let header: StoredHeader =
        serde_json::from_slice(line).map_err(|_| UsageFailure::UsageFileCorrupt)?;
    validate_record_work_item(line)?;
    if header.schema > USAGE_FILE_SCHEMA {
        return Err(UsageFailure::UsageFileSchema {
            schema: header.schema,
        });
    }
    if header.kind != "header" {
        return Err(UsageFailure::UsageFileCorrupt);
    }
    Ok(UsageFileHeader {
        schema: header.schema,
        display_name: header.display_name.as_str().map(str::to_owned),
    })
}

// A record no row the writer produces could be refuses the whole file.
pub(super) fn parse_store_line(schema: u32, line: &[u8]) -> Result<StoreLine, UsageFailure> {
    if is_allowance_record(schema, line) {
        validate_record_work_item(line)?;
        return serde_json::from_slice::<WeeklyAllowance>(line)
            .map(StoreLine::Allowance)
            .map_err(|_| UsageFailure::UsageFileCorrupt);
    }
    let row: UsageRow = serde_json::from_slice(line).map_err(|_| UsageFailure::UsageFileCorrupt)?;
    if !output_flags_admissible(&row)
        || (row.codex_work_item.is_some() && row.runtime != RUNTIME_CODEX)
    {
        return Err(UsageFailure::UsageFileCorrupt);
    }
    Ok(StoreLine::Turn(Box::new(row)))
}

// An unreadable or duplicate record refuses the whole file.
#[cfg(test)]
pub(super) fn parse_store(bytes: &[u8]) -> Result<UsageStore, UsageFailure> {
    let mut lines = bytes
        .split(|&byte| byte == b'\n')
        .filter(|line| !line.is_empty());
    let header = parse_store_header(lines.next().ok_or(UsageFailure::UsageFileCorrupt)?)?;
    lines.try_fold(UsageStore::default(), |mut store, line| {
        let added = match parse_store_line(header.schema, line)? {
            StoreLine::Allowance(reading) => store.allowance_readings.insert(reading),
            StoreLine::Turn(row) => store
                .turns
                .insert((row.runtime.clone(), row.turn_id.clone()), *row)
                .is_none(),
        };
        added.then_some(store).ok_or(UsageFailure::UsageFileCorrupt)
    })
}

// The only (outputRecorded, outputSource) pairs the writer produces: neither key on a row written
// before they existed, a transcript count on any runtime, and on a Claude Code row a placeholder or
// a telemetry recovery. Any other pair contradicts itself.
pub(super) fn output_flags_admissible(row: &UsageRow) -> bool {
    let claude_code = row.runtime == RUNTIME_CLAUDE_CODE;
    match (row.output_recorded, row.output_source) {
        (None, None) | (Some(true), Some(OutputSource::Transcript)) => true,
        (Some(true), Some(OutputSource::Telemetry))
        | (Some(false), Some(OutputSource::Transcript)) => claude_code,
        _ => false,
    }
}

// A reader never sees a half-written file: the text lands in a sibling temp file, then replaces
// the target in one rename.
pub(super) fn write_atomically(path: &Path, text: &str) -> io::Result<()> {
    let mut temp = path.as_os_str().to_owned();
    temp.push(".tmp");
    fs::write(&temp, text)?;
    fs::rename(&temp, path)
}

// A longer line makes the usage file unreadable.
pub(super) const USAGE_LINE_MAX_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredWorkItem<'a> {
    #[serde(borrow, default, deserialize_with = "present_raw_value")]
    codex_work_item: Option<&'a RawValue>,
}

fn present_raw_value<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<&'de RawValue>, D::Error> {
    <&RawValue>::deserialize(deserializer).map(Some)
}

// A header or allowance line carries no Codex decision: one present, or a repeated key that makes
// a present decision ambiguous, refuses the file.
fn validate_record_work_item(line: &[u8]) -> Result<(), UsageFailure> {
    if !line.trim_ascii_start().starts_with(b"{") {
        serde_json::from_slice::<&RawValue>(line).map_err(|_| UsageFailure::UsageFileCorrupt)?;
        return Ok(());
    }
    let present = match serde_json::from_slice::<StoredWorkItem>(line) {
        Ok(record) => record.codex_work_item.is_some(),
        Err(_) => serde_json::from_slice::<BTreeMap<String, &RawValue>>(line)
            .map_err(|_| UsageFailure::UsageFileCorrupt)?
            .contains_key("codexWorkItem"),
    };
    if present {
        return Err(UsageFailure::UsageFileCorrupt);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
