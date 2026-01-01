use super::antigravity::root_folders;
use super::Source;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::{fs, io};

// The read set in sorted path order. Matching the exact names leaves out the copies Claude Code
// keeps beside a transcript (`.pre-move-backup`, `.orphaned-*`, `.superseded-*`), whose turns
// would otherwise count twice.
pub(super) fn transcript_paths(projects: &Path) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for project in fs::read_dir(projects)? {
        let project = project?.path();
        if !project.is_dir() {
            continue;
        }
        for entry in fs::read_dir(&project)? {
            let entry = entry?.path();
            let name = file_name(&entry);
            if entry.is_file() && name.strip_suffix(".jsonl").is_some_and(is_uuid) {
                paths.push(entry);
            } else if entry.is_dir() && is_uuid(name) && entry.join("subagents").is_dir() {
                push_subagent_transcripts(&entry.join("subagents"), &mut paths)?;
                let workflows = entry.join("subagents/workflows");
                if !workflows.is_dir() {
                    continue;
                }
                for workflow in fs::read_dir(workflows)? {
                    let workflow = workflow?.path();
                    if workflow.is_dir() && is_workflow_folder(file_name(&workflow)) {
                        push_subagent_transcripts(&workflow, &mut paths)?;
                    }
                }
            }
        }
    }
    paths.sort();
    Ok(paths)
}

// The rollouts under a Codex root in sorted path order: every `rollout-*.jsonl` at any depth under
// `sessions`, and those directly in `archived_sessions`. Neither folder existing reads nothing.
pub(super) fn codex_rollout_paths(root: &Path) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    let sessions = root.join("sessions");
    if sessions.is_dir() {
        push_rollouts(&sessions, &mut BTreeSet::new(), &mut paths)?;
    }
    let archived = root.join("archived_sessions");
    if archived.is_dir() {
        for entry in fs::read_dir(archived)? {
            let entry = entry?.path();
            if entry.is_file() && is_rollout(file_name(&entry)) {
                paths.push(entry);
            }
        }
    }
    paths.sort();
    Ok(paths)
}

// Symbolic links are followed, so each folder is walked once by its canonical path, or a link
// back up the tree would walk it again at every depth.
fn push_rollouts(
    folder: &Path,
    walked: &mut BTreeSet<PathBuf>,
    paths: &mut Vec<PathBuf>,
) -> io::Result<()> {
    if !walked.insert(fs::canonicalize(folder)?) {
        return Ok(());
    }
    for entry in fs::read_dir(folder)? {
        let entry = entry?.path();
        if entry.is_dir() {
            push_rollouts(&entry, walked, paths)?;
        } else if entry.is_file() && is_rollout(file_name(&entry)) {
            paths.push(entry);
        }
    }
    Ok(())
}

// Antigravity's `brain` folder, when it and each folder above it up to `home` is a folder and not
// a link.
pub(super) fn antigravity_brain(home: &Path) -> Option<PathBuf> {
    root_folders(home)
        .map(|folder| real_folder(&folder).then_some(folder))
        .collect::<Option<Vec<_>>>()?
        .pop()
}

// Each conversation's transcript, `brain/<uuid>/.system_generated/logs/transcript.jsonl`, in sorted
// path order. Links are never followed: a linked folder or file on the way is skipped, and so is a
// folder that cannot be listed, since the transcripts are opened again without following links.
pub(super) fn antigravity_transcript_paths(home: &Path) -> Vec<(Source, PathBuf)> {
    let Some(brain) = antigravity_brain(home) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(brain) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|conversation| is_uuid(file_name(conversation)) && real_folder(conversation))
        .map(|conversation| conversation.join(".system_generated"))
        .filter(|folder| real_folder(folder) && real_folder(&folder.join("logs")))
        .map(|folder| folder.join("logs/transcript.jsonl"))
        .filter(|transcript| fs::symlink_metadata(transcript).is_ok_and(|m| m.is_file()))
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|path| (Source::Antigravity, path))
        .collect()
}

fn real_folder(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir())
}

fn is_rollout(name: &str) -> bool {
    name.strip_prefix("rollout-")
        .and_then(|name| name.strip_suffix(".jsonl"))
        .is_some_and(|stem| !stem.is_empty())
}

fn push_subagent_transcripts(folder: &Path, paths: &mut Vec<PathBuf>) -> io::Result<()> {
    for subagent in fs::read_dir(folder)? {
        let subagent = subagent?.path();
        if subagent.is_file() && is_subagent_transcript(file_name(&subagent)) {
            paths.push(subagent);
        }
    }
    Ok(())
}

pub(super) fn file_name(path: &Path) -> &str {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
}

fn is_uuid(name: &str) -> bool {
    name.len() == 36
        && name.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

pub(super) fn is_subagent_transcript(name: &str) -> bool {
    name.strip_prefix("agent-")
        .and_then(|name| name.strip_suffix(".jsonl"))
        .is_some_and(|hex| !hex.is_empty() && hex.chars().all(|c| c.is_ascii_hexdigit()))
}

fn is_workflow_folder(name: &str) -> bool {
    name.strip_prefix("wf_")
        .is_some_and(|id| !id.is_empty() && id.chars().all(|c| c == '-' || c.is_ascii_hexdigit()))
}

// A runtime's folder to read: a typed override, else its environment variable (`CLAUDE_CONFIG_DIR`,
// `CODEX_HOME`), else `~/<default_name>` (`.claude`, `.codex`). A blank value counts as unset. A
// typed `~` or `~/...` is under the home folder; nothing else is expanded.
pub(super) fn source_root(
    override_dir: Option<&str>,
    env_dir: Option<&str>,
    home: &Path,
    default_name: &str,
) -> PathBuf {
    fn set(dir: Option<&str>) -> Option<&str> {
        dir.map(str::trim).filter(|dir| !dir.is_empty())
    }
    let Some(typed) = set(override_dir) else {
        return set(env_dir).map_or_else(|| home.join(default_name), PathBuf::from);
    };
    let separator = |c: char| c == '/' || (cfg!(windows) && c == '\\');
    match typed.strip_prefix('~') {
        Some("") => home.to_path_buf(),
        Some(rest) if rest.starts_with(separator) => home.join(rest.trim_start_matches(separator)),
        _ => PathBuf::from(typed),
    }
}

#[cfg(test)]
mod tests;
