use super::antigravity::{read_antigravity_transcript, read_contained};
use super::claude_code::{read_claude_transcript, subagent_type};
use super::codex::{read_codex_rollout, CodexStartEvidence};
use super::discovery::{file_name, is_subagent_transcript};
use super::repositories::{resolve_repositories, RepositoryRule};
use super::{
    CodexWorkItem, Source, StartType, Thread, TranscriptRead, UsageRow, WeeklyAllowance,
    RUNTIME_CLAUDE_CODE, RUNTIME_CODEX,
};

use std::cmp::Ordering;
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::{fs, io};

use crate::json_lines::json_line;

// The count and type candidates by runtime and Turn ID, with start evidence folded separately.
#[derive(Default)]
pub(super) struct TurnCopies {
    turns: BTreeMap<(String, String), Kept>,
    claude_start_types: BTreeMap<String, StartType>,
    codex_start_evidence: BTreeMap<String, CodexStartEvidence>,
    pub(super) allowance_readings: BTreeSet<WeeklyAllowance>,
}

impl TurnCopies {
    pub(super) fn apply_retained_claude_start_types(
        &self,
        previous: &mut BTreeMap<(String, String), UsageRow>,
    ) {
        if self.claude_start_types.is_empty() {
            return;
        }
        for row in previous
            .values_mut()
            .filter(|row| row.runtime == RUNTIME_CLAUDE_CODE)
        {
            if let Some(&start_type) = self.claude_start_types.get(&row.session_id) {
                row.start_type = Some(start_type);
            }
        }
    }
}

// Folds transcripts in any order and returns each one's yield in the order given. An Antigravity
// transcript is opened from `home` without following links; one refused, a link or non-file swapped in
// since discovery, yields nothing, and any other failed read fails the run as Claude Code's and Codex's do.
pub(super) fn read_transcripts(
    transcripts: &[(Source, PathBuf)],
    copies: &mut TurnCopies,
    home: &Path,
) -> io::Result<Vec<TranscriptRead>> {
    let mut yields = Vec::with_capacity(transcripts.len());
    for (source, path) in transcripts {
        let bytes = match source {
            Source::Antigravity => match read_contained(home, path) {
                Err(error) if error.kind() == io::ErrorKind::InvalidInput => Vec::new(),
                read => read?,
            },
            Source::ClaudeCode | Source::Codex => fs::read(path)?,
        };
        let (own_turns, yielded, codex_evidence) = match source {
            Source::ClaudeCode => {
                let is_subagent_path = is_subagent_transcript(file_name(path));
                let agent_type = is_subagent_path.then(|| subagent_type(path)).flatten();
                let (own_turns, yielded, start_types) =
                    read_claude_transcript(&bytes, agent_type.as_deref(), is_subagent_path);
                for (session_id, start_type) in start_types {
                    copies
                        .claude_start_types
                        .entry(session_id)
                        .and_modify(|known| *known = known.reconcile(start_type))
                        .or_insert(start_type);
                }
                (own_turns, yielded, None)
            }
            Source::Codex => {
                let rollout = read_codex_rollout(&bytes);
                copies.allowance_readings.extend(rollout.allowance_readings);
                (rollout.turns, rollout.read, Some(rollout.start_evidence))
            }
            Source::Antigravity => {
                let (own_turns, yielded) = read_antigravity_transcript(&bytes, path);
                (own_turns, yielded, None)
            }
        };
        for (turn_id, row) in own_turns {
            if let Some(evidence) = codex_evidence {
                copies
                    .codex_start_evidence
                    .entry(turn_id.clone())
                    .and_modify(|known| *known = reconcile_codex(*known, evidence))
                    .or_insert(evidence);
            }
            keep_preferred(&mut copies.turns, (row.runtime.clone(), turn_id), row);
        }
        yields.push(yielded);
    }
    Ok(yields)
}

fn reconcile_codex(left: CodexStartEvidence, right: CodexStartEvidence) -> CodexStartEvidence {
    use CodexStartEvidence::{Direct, Replay, Unidentified};
    match (left, right) {
        (Direct(a), Direct(b)) => Direct(a.reconcile(b)),
        (Direct(start_type), _) | (_, Direct(start_type)) => Direct(start_type),
        (Replay, Replay) => Replay,
        _ => Unidentified,
    }
}

// One row per model response and runtime, once every copy is folded. `home` bounds the repository
// walk; `known_remotes` are the (working directory, repository) pairs earlier runs resolved by
// `remote`, which the `heuristic` rule matches against alongside this run's. A replay keeps the
// work item and recorded remote of the stored response it repeats, and no other.
pub(super) fn merge_turns(
    copies: TurnCopies,
    home: &Path,
    known_remotes: &[(String, String)],
    previous: &BTreeMap<(String, String), UsageRow>,
) -> Vec<UsageRow> {
    let mut rows = Vec::with_capacity(copies.turns.len());
    // Adding start types here keeps them out of the serialized count/type tie-break.
    for (key, kept) in copies.turns {
        let mut row = kept.merged();
        row.start_type = match row.runtime.as_str() {
            RUNTIME_CLAUDE_CODE => copies.claude_start_types.get(&row.session_id).copied(),
            RUNTIME_CODEX => match copies.codex_start_evidence.get(&row.turn_id) {
                Some(CodexStartEvidence::Direct(start_type)) => Some(*start_type),
                Some(CodexStartEvidence::Replay) => {
                    let previous = previous.get(&key);
                    if row.codex_work_item == Some(CodexWorkItem::Replay) {
                        let repeated =
                            previous.filter(|stored| matches_recorded_response(&row, stored));
                        row.codex_work_item = Some(
                            repeated
                                .and_then(|stored| stored.codex_work_item.clone())
                                .unwrap_or(CodexWorkItem::Unattributed),
                        );
                        if let Some(stored) = repeated
                            .filter(|stored| stored.repository_rule == RepositoryRule::Remote)
                        {
                            row.repository = stored.repository.clone();
                            row.repository_rule = RepositoryRule::Remote;
                        }
                    }
                    previous.and_then(|row| row.start_type)
                }
                _ => None,
            },
            _ => None,
        };
        rows.push(row);
    }
    resolve_repositories(&mut rows, home, known_remotes);
    rows
}

fn matches_recorded_response(replay: &UsageRow, stored: &UsageRow) -> bool {
    replay.session_id == stored.session_id
        && replay.timestamp == stored.timestamp
        && replay.model == stored.model
        && replay.input_tokens == stored.input_tokens
        && replay.output_tokens == stored.output_tokens
        && replay.cache_read_tokens == stored.cache_read_tokens
        && replay.thinking_tokens == stored.thinking_tokens
}

// The copies of one turn a fold keeps: the one whose counts the row takes and the one whose agent
// type it takes, merged once every copy is folded so neither choice depends on the other.
pub(super) struct Kept {
    counts: UsageRow,
    typed: UsageRow,
}

impl Kept {
    fn merged(self) -> UsageRow {
        UsageRow {
            agent_type: self.typed.agent_type,
            ..self.counts
        }
    }
}

// Two transcripts holding the same turn keep one row, whichever is read first. For Claude Code the
// type comes from the copy naming the most specific subagent type, then a recorded output count
// over a placeholder, then the larger output count, the later timestamp, and the greater serialised
// row; the counts come from the copy ranked the same way but with a recorded count first. For
// Codex, whose forks replay their parent's turns, one copy supplies both: the main thread's, then
// the earlier timestamp, then the greater serialised row.
fn keep_preferred<K: Ord>(rows: &mut BTreeMap<K, Kept>, key: K, row: UsageRow) {
    match rows.entry(key) {
        Entry::Vacant(slot) => {
            slot.insert(Kept {
                counts: row.clone(),
                typed: row,
            });
        }
        Entry::Occupied(mut slot) => {
            let kept = slot.get_mut();
            if preference(&row, &kept.typed).is_gt() {
                kept.typed = row.clone();
            }
            match counts_preference(&row, &kept.counts) {
                Ordering::Greater => kept.counts = row,
                Ordering::Equal if row.runtime == RUNTIME_CODEX => {
                    let left = &mut kept.counts;
                    // A replay supplies no checkout evidence or recorded remote. Original copies
                    // that conflict on either abstain on it.
                    if left.codex_work_item == Some(CodexWorkItem::Replay) {
                        left.codex_work_item = row.codex_work_item;
                        left.repository = row.repository;
                        left.repository_rule = row.repository_rule;
                    } else if row.codex_work_item != Some(CodexWorkItem::Replay) {
                        if left.codex_work_item != row.codex_work_item {
                            left.codex_work_item = Some(CodexWorkItem::Unattributed);
                        }
                        if left.repository != row.repository {
                            left.repository = None;
                            left.repository_rule = RepositoryRule::Unattributed;
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

fn counts_preference(row: &UsageRow, other: &UsageRow) -> Ordering {
    if row.runtime == RUNTIME_CODEX {
        return preference(row, other);
    }
    row.output_recorded
        .cmp(&other.output_recorded)
        .then_with(|| preference(row, other))
}

fn preference(row: &UsageRow, other: &UsageRow) -> Ordering {
    if row.runtime == RUNTIME_CODEX {
        let main = |row: &UsageRow| matches!(row.thread, Thread::Main);
        let old_payload = |row: &UsageRow| {
            let mut row = row.clone();
            row.codex_work_item = None;
            row.repository = None;
            row.repository_rule = RepositoryRule::Unattributed;
            json_line(&row)
        };
        return main(row)
            .cmp(&main(other))
            .then_with(|| other.timestamp.cmp(&row.timestamp))
            .then_with(|| old_payload(row).cmp(&old_payload(other)));
    }
    // Moved project folders duplicate a session; the sparser copy's type defaults to general-purpose or none.
    let specificity = |row: &UsageRow| match row.agent_type.as_deref() {
        None => 0,
        Some("general-purpose") => 1,
        Some(_) => 2,
    };
    (
        specificity(row),
        row.output_recorded,
        row.output_tokens,
        &row.timestamp,
    )
        .cmp(&(
            specificity(other),
            other.output_recorded,
            other.output_tokens,
            &other.timestamp,
        ))
        .then_with(|| json_line(row).cmp(&json_line(other)))
}

#[cfg(test)]
mod tests;
