use super::repositories::RepositoryRule;
use super::view_readable::view_readable;
use super::{
    jsonl_lines, OutputSource, RowKind, StartType, Thread, TranscriptRead, UsageRow,
    RUNTIME_CLAUDE_CODE,
};

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::Deserialize;

// The model Claude Code records on a line it wrote itself (a rate-limit or API error notice). The
// line reuses the failed request's id with zeroed usage, so admitting it would erase the real turn.
const SYNTHETIC_MODEL: &str = "<synthetic>";

// Exactly the keys the read set names; the deserialiser passes over every other key unkept.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    timestamp: Option<String>,
    session_id: Option<String>,
    request_id: Option<String>,
    cwd: Option<String>,
    git_branch: Option<String>,
    is_sidechain: Option<bool>,
    agent_id: Option<String>,
    message: Option<TranscriptMessage>,
}

#[derive(Deserialize)]
struct TranscriptRoute {
    entrypoint: Option<String>,
}

#[derive(Deserialize)]
struct TranscriptMessage {
    model: Option<String>,
    // Presence only: a line with none holds a placeholder output count, not the reply's final one.
    stop_reason: Option<serde::de::IgnoredAny>,
    usage: Option<TranscriptUsage>,
}

// A count that is not a non-negative integer fails the whole line, which is then skipped.
#[derive(Deserialize)]
struct TranscriptUsage {
    input_tokens: u64,
    output_tokens: u64,
    cache_read_input_tokens: Option<u64>,
    cache_creation: Option<CacheCreation>,
    output_tokens_details: Option<OutputTokensDetails>,
}

#[derive(Deserialize)]
struct CacheCreation {
    ephemeral_5m_input_tokens: Option<u64>,
    ephemeral_1h_input_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct OutputTokensDetails {
    thinking_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct SubagentMeta {
    #[serde(rename = "agentType")]
    agent_type: Option<String>,
}

enum Admission {
    NotATurn,
    Skipped,
    Unkeyed,
    Turn(Box<UsageRow>),
}

pub(super) fn read_claude_transcript(
    bytes: &[u8],
    agent_type: Option<&str>,
    is_subagent_path: bool,
) -> (
    BTreeMap<String, UsageRow>,
    TranscriptRead,
    BTreeMap<String, StartType>,
) {
    let mut yielded = TranscriptRead::default();
    let mut own_turns = BTreeMap::new();
    let mut session_ids = BTreeSet::new();
    let mut start_types = BTreeMap::<String, StartType>::new();
    for line in jsonl_lines(bytes) {
        match admit(line, agent_type) {
            // Streaming writes a line per content block under one requestId, the usage growing
            // as it goes. Route evidence from every admitted main line survives count deduplication.
            Admission::Turn(row) => {
                if !row.session_id.trim().is_empty() {
                    session_ids.insert(row.session_id.clone());
                    let start_type = if !is_subagent_path && matches!(row.thread, Thread::Main) {
                        transcript_start_type(line)
                    } else {
                        None
                    };
                    if let Some(start_type) = start_type {
                        start_types
                            .entry(row.session_id.clone())
                            .and_modify(|known| *known = known.reconcile(start_type))
                            .or_insert(start_type);
                    }
                }
                own_turns.insert(row.turn_id.clone(), *row);
            }
            Admission::Skipped => yielded.skipped += 1,
            Admission::Unkeyed => yielded.unkeyed += 1,
            Admission::NotATurn => {}
        }
    }
    yielded.turn_ids = own_turns.keys().cloned().collect();
    yielded.claude_session_ids = session_ids.into_iter().collect();
    (own_turns, yielded, start_types)
}

// A known subagent transcript's type sits in its sibling `.meta.json`.
pub(super) fn subagent_type(transcript: &Path) -> Option<String> {
    let meta = fs::read(transcript.with_extension("meta.json")).ok()?;
    serde_json::from_slice::<SubagentMeta>(&meta)
        .ok()?
        .agent_type
}

fn admit(line: &[u8], agent_type: Option<&str>) -> Admission {
    let Ok(line) = serde_json::from_slice::<TranscriptLine>(line) else {
        return Admission::Skipped;
    };
    let Some(TranscriptMessage {
        model,
        stop_reason,
        usage: Some(usage),
    }) = line.message
    else {
        return Admission::NotATurn;
    };
    if line.kind.as_deref() != Some("assistant") || model.as_deref() == Some(SYNTHETIC_MODEL) {
        return Admission::NotATurn;
    }
    let Some(turn_id) = line.request_id else {
        return Admission::Unkeyed;
    };
    let (Some(session_id), Some(timestamp), Some(model), Some(cwd)) =
        (line.session_id, line.timestamp, model, line.cwd)
    else {
        return Admission::Skipped;
    };
    let cache_creation = usage.cache_creation.as_ref();
    let subagent = line.is_sidechain == Some(true) || line.agent_id.is_some();
    let row = UsageRow {
        kind: RowKind::Turn,
        runtime: RUNTIME_CLAUDE_CODE.to_string(),
        turn_id,
        session_id,
        timestamp,
        model,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        output_recorded: Some(stop_reason.is_some()),
        output_source: Some(OutputSource::Transcript),
        cache_read_tokens: usage.cache_read_input_tokens,
        cache_write_5m_tokens: cache_creation.and_then(|c| c.ephemeral_5m_input_tokens),
        cache_write_1h_tokens: cache_creation.and_then(|c| c.ephemeral_1h_input_tokens),
        cache_write_tokens: None,
        thinking_tokens: usage.output_tokens_details.and_then(|d| d.thinking_tokens),
        thread: if subagent {
            Thread::Subagent
        } else {
            Thread::Main
        },
        agent_type: agent_type.map(str::to_owned),
        working_directory: cwd.replace('\\', "/"),
        branch: line.git_branch,
        // Set for every row by resolve_repositories before the rows leave merge_turns.
        repository: None,
        repository_rule: RepositoryRule::Unattributed,
        start_type: None,
        codex_work_item: None,
    };
    if view_readable(&row) {
        Admission::Turn(Box::new(row))
    } else {
        Admission::Skipped
    }
}

fn transcript_start_type(line: &[u8]) -> Option<StartType> {
    // Decode separately so malformed route metadata cannot discard valid counts.
    let Ok(route) = serde_json::from_slice::<TranscriptRoute>(line) else {
        return Some(StartType::Unattributed);
    };
    route
        .entrypoint
        .map(|entrypoint| match entrypoint.as_str() {
            "claude-desktop" => StartType::DesktopApp,
            "sdk-cli" => StartType::Launcher,
            "cli" => StartType::Terminal,
            _ => StartType::Unattributed,
        })
}

#[cfg(test)]
mod tests;
