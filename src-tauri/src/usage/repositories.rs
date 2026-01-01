use super::UsageRow;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum RepositoryRule {
    Remote,
    Heuristic,
    Unattributed,
}

// What the walk up from a working directory found.
enum GitLookup {
    NoRepository,
    NoOrigin,
    Origin(String),
}

pub(super) fn resolve_repositories(
    rows: &mut [UsageRow],
    home: &Path,
    known_remotes: &[(String, String)],
) {
    let home_text = home.to_string_lossy().replace('\\', "/");
    let home = fs::canonicalize(home).ok();
    let home_repository = match home.as_deref().and_then(repository_at) {
        Some(GitLookup::Origin(repository)) => Some(repository),
        _ => None,
    };
    let lookups: BTreeMap<String, GitLookup> = rows
        .iter()
        .map(|row| row.working_directory.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(|folder| {
            let lookup = home
                .as_deref()
                .map_or(GitLookup::NoRepository, |home| git_lookup(&folder, home));
            (folder, lookup)
        })
        .collect();
    // A repository at home, such as dotfiles, holds every folder below it, so it decides none.
    let candidates: BTreeSet<(&str, &str)> = known_remotes
        .iter()
        .map(|(folder, repository)| (folder.as_str(), repository.as_str()))
        .chain(lookups.iter().filter_map(|(folder, lookup)| match lookup {
            GitLookup::Origin(repository) => Some((folder.as_str(), repository.as_str())),
            _ => None,
        }))
        .filter(|(folder, repository)| {
            is_plain(folder) && Some(*repository) != home_repository.as_deref()
        })
        .collect();
    for row in rows.iter_mut() {
        let (repository, rule) = match &lookups[&row.working_directory] {
            GitLookup::Origin(repository) => (Some(repository.clone()), RepositoryRule::Remote),
            GitLookup::NoOrigin => (None, RepositoryRule::Unattributed),
            // A Codex Turn arrives `remote` with the repository its rollout recorded for the checkout,
            // kept only for an absolute folder in plain spelling.
            GitLookup::NoRepository
                if row.repository_rule == RepositoryRule::Remote
                    && Path::new(&row.working_directory).is_absolute()
                    && is_plain(&row.working_directory) =>
            {
                continue
            }
            GitLookup::NoRepository => heuristic(&row.working_directory, &home_text, &candidates),
        };
        row.repository = repository;
        row.repository_rule = rule;
    }
}

// The `heuristic` rule for a folder no walk attributed: the longest existing attributed folder
// holding it, else attributed folders with its checkout name. A match naming two repositories
// decides nothing. A folder not in plain spelling is decided by none.
fn heuristic(
    working_directory: &str,
    home_text: &str,
    candidates: &BTreeSet<(&str, &str)>,
) -> (Option<String>, RepositoryRule) {
    if !is_plain(working_directory) {
        return (None, RepositoryRule::Unattributed);
    }
    let container = container(working_directory);
    let holding: Vec<(&str, &str)> = candidates
        .iter()
        .copied()
        .filter(|(folder, _)| {
            Path::new(folder).is_absolute()
                && is_below(working_directory, folder)
                && !is_at_or_below(home_text, folder)
                && container
                    .as_deref()
                    .is_none_or(|container| is_at_or_below(folder, container))
                && Path::new(folder).is_dir()
        })
        .collect();
    let repositories: BTreeSet<&str> = match holding.iter().map(|(folder, _)| folder.len()).max() {
        Some(longest) => holding
            .iter()
            .filter(|(folder, _)| folder.len() == longest)
            .map(|(_, repository)| *repository)
            .collect(),
        None => {
            let name = checkout_name(working_directory);
            candidates
                .iter()
                .filter(|(folder, _)| checkout_name(folder) == name)
                .map(|(_, repository)| *repository)
                .collect()
        }
    };
    match (repositories.first(), repositories.len()) {
        (Some(repository), 1) => (Some(repository.to_string()), RepositoryRule::Heuristic),
        _ => (None, RepositoryRule::Unattributed),
    }
}

// Whole components: `/a/flow` holds `/a/flow/x` but not `/a/flowgauge`.
fn is_below(folder: &str, ancestor: &str) -> bool {
    folder
        .strip_prefix(ancestor.trim_end_matches('/'))
        .is_some_and(|rest| rest.len() > 1 && rest.starts_with('/'))
}

fn is_at_or_below(folder: &str, ancestor: &str) -> bool {
    folder == ancestor || is_below(folder, ancestor)
}

// Plain spelling: no `.` or `..` component, no repeated separator and no trailing separator, a
// root such as `/` or `C:/` excepted. Only plain text can be judged by its components.
fn is_plain(folder: &str) -> bool {
    let rest = match folder.as_bytes() {
        [drive, b':', b'/', ..] if drive.is_ascii_alphabetic() => &folder[3..],
        [b'/', ..] => &folder[1..],
        _ => folder,
    };
    rest.is_empty() || rest.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

// The walk never leaves the canonical home folder: a working directory outside it once `..` and
// symbolic links are resolved (or relative, as a Windows path read on another system is) reads
// nothing, as does one it cannot read. A missing folder in plain spelling walks from its nearest
// existing folder, never reaching home or rising above its container, so a home or hub repository
// never claims it.
fn git_lookup(working_directory: &str, canonical_home: &Path) -> GitLookup {
    let folder = Path::new(working_directory);
    if !folder.is_absolute() {
        return GitLookup::NoRepository;
    }
    let (start, gone_bound) = match fs::canonicalize(folder) {
        Ok(folder) if folder.starts_with(canonical_home) && folder.is_dir() => (folder, None),
        Ok(_) => return GitLookup::NoRepository,
        Err(error)
            if error.kind() == std::io::ErrorKind::NotFound && is_plain(working_directory) =>
        {
            match gone_walk(working_directory, canonical_home) {
                Some((start, bound)) => (start, Some(bound)),
                None => return GitLookup::NoRepository,
            }
        }
        Err(_) => return GitLookup::NoRepository,
    };
    start
        .ancestors()
        .take_while(|a| a.starts_with(canonical_home))
        .take_while(|a| {
            gone_bound
                .as_deref()
                .is_none_or(|bound| a.starts_with(bound) && *a != canonical_home)
        })
        .find_map(repository_at)
        .unwrap_or(GitLookup::NoRepository)
}

// Where a gone working directory's walk starts, its nearest existing folder, and the folder the
// walk stays inside: its container, which must exist and hold the start, else home. The walk
// itself reads nothing at or above home.
fn gone_walk(working_directory: &str, canonical_home: &Path) -> Option<(PathBuf, PathBuf)> {
    let start = Path::new(working_directory)
        .ancestors()
        .skip(1)
        .find_map(|ancestor| fs::canonicalize(ancestor).ok())?;
    let bound = match container(working_directory) {
        Some(container) => fs::canonicalize(container)
            .ok()
            .filter(|container| start.starts_with(container))?,
        None => canonical_home.to_path_buf(),
    };
    Some((start, bound))
}

// What a folder's own `.git` says, if it has one.
fn repository_at(folder: &Path) -> Option<GitLookup> {
    let dot_git = folder.join(".git");
    let config = if dot_git.is_dir() {
        Some(dot_git.join("config"))
    } else if dot_git.is_file() {
        linked_config(&dot_git)
    } else {
        return None;
    };
    let repository = config
        .and_then(|config| fs::read_to_string(config).ok())
        .as_deref()
        .and_then(origin_url)
        .and_then(normalise_remote_url);
    Some(repository.map_or(GitLookup::NoOrigin, GitLookup::Origin))
}

// A linked worktree's `.git` is a file, `gitdir: <path>`, naming its private folder, whose
// `commondir` leads to the shared folder holding `config`. A private folder without `commondir`
// (a submodule's) is itself the shared folder.
fn linked_config(dot_git: &Path) -> Option<PathBuf> {
    let pointer = fs::read_to_string(dot_git).ok()?;
    let gitdir = dot_git
        .parent()?
        .join(pointer.trim().strip_prefix("gitdir:")?.trim());
    let common = match fs::read_to_string(gitdir.join("commondir")) {
        Ok(commondir) => gitdir.join(commondir.trim()),
        Err(_) => gitdir,
    };
    Some(common.join("config"))
}

// `url` in the `[remote "origin"]` section of a git config. Section names are case-insensitive;
// the remote's name is not.
fn origin_url(config: &str) -> Option<&str> {
    let mut in_origin = false;
    for line in config.lines().map(str::trim) {
        if let Some(header) = line.strip_prefix('[') {
            let header = header.split_once(']').map_or(header, |(inner, _)| inner);
            in_origin = header
                .split_once(char::is_whitespace)
                .is_some_and(|(section, name)| {
                    section.eq_ignore_ascii_case("remote") && name.trim() == "\"origin\""
                });
        } else if in_origin {
            let url = line
                .split_once('=')
                .filter(|(key, _)| key.trim().eq_ignore_ascii_case("url"));
            if let Some((_, value)) = url {
                return Some(value.trim().trim_matches('"'));
            }
        }
    }
    None
}

fn remote_without_query_or_fragment(url: &str) -> &str {
    url.split_once(['?', '#']).map_or(url, |(remote, _)| remote)
}

// `host/owner/name` from the https, ssh and scp-like (`git@host:owner/name`) forms. Userinfo
// (`user:token@`), port, query, fragment and a trailing `.git` are dropped, and anything still carrying `@`
// or `:` is refused, so a credential kept in a remote URL cannot reach the file.
fn normalise_remote_url(url: &str) -> Option<String> {
    let url = remote_without_query_or_fragment(url);
    let (authority, path) = match url.split_once("://") {
        Some((_, rest)) => rest.split_once('/')?,
        None => url.split_once(':')?,
    };
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    let host = host.split_once(':').map_or(host, |(host, _)| host);
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!host.is_empty() && path.contains('/') && !path.contains(['@', ':']))
        .then(|| format!("{}/{path}", host.to_ascii_lowercase()))
}

// A rollout's recorded remote in the spelling the live lookup gives it, admitted only where its
// lowercase form is a valid work-item scope.
pub(super) fn recorded_repository(url: &str) -> Option<String> {
    if url.chars().any(char::is_control) {
        return None;
    }
    if remote_without_query_or_fragment(url)
        .split_once("://")
        .is_some_and(|(scheme, _)| {
            !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("ssh")
        })
    {
        return None;
    }
    let repository = normalise_remote_url(url)?;
    valid_work_item_scope(&repository.to_ascii_lowercase()).then_some(repository)
}

pub(super) fn valid_work_item_scope(scope: &str) -> bool {
    let mut parts = scope.split('/');
    let (Some(host), Some(owner), Some(repo), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let alnum = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    host.len() <= 253
        && host.contains('.')
        && host.split('.').all(|label| {
            label.len() <= 63
                && label.bytes().next().is_some_and(alnum)
                && label.bytes().next_back().is_some_and(alnum)
                && label.bytes().all(|byte| alnum(byte) || byte == b'-')
        })
        && owner.bytes().next().is_some_and(alnum)
        && owner
            .bytes()
            .all(|byte| alnum(byte) || b"_-".contains(&byte))
        && !matches!(repo, "" | "." | "..")
        && repo
            .bytes()
            .all(|byte| alnum(byte) || b"._-".contains(&byte))
}

pub(super) fn valid_work_item_number(number: &str) -> bool {
    number.len() <= 9 && positive_digits(number)
}

pub(super) fn valid_jira_key(key: &str) -> bool {
    let Some((project, number)) = key.split_once('-') else {
        return false;
    };
    project.len() >= 2
        && project
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_uppercase())
        && project
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
        && positive_digits(number)
}

fn positive_digits(number: &str) -> bool {
    number
        .as_bytes()
        .first()
        .is_some_and(|byte| (b'1'..=b'9').contains(byte))
        && number.bytes().all(|byte| byte.is_ascii_digit())
}

// A checkout layout recognised at one component of a path.
enum Layout {
    // `<r>/.claude/worktrees/<n>`, named for `r`.
    ClaudeWorktree,
    // `.codex/worktrees/<id>/<n>`, named for `n`; `<id>` contains the checkout.
    CodexWorktree,
    // `<h>/worktrees/<p>/job-<N>`, named for `p`, which contains the job.
    HubJob,
    // `<r>/jobs/<N>` and `<r>/worktrees/<n>`, named for `r`.
    Nested,
}

fn layout(parts: &[&str], i: usize) -> Option<Layout> {
    let present = |j: Option<usize>| {
        j.and_then(|j| parts.get(j))
            .is_some_and(|part| !part.is_empty())
    };
    let job = |j: usize| {
        parts
            .get(j)
            .and_then(|part| part.strip_prefix("job-"))
            .is_some_and(valid_work_item_number)
    };
    let (before, next) = (i.checked_sub(1), Some(i + 1));
    match (parts[i], before.map(|j| parts[j])) {
        ("worktrees", Some(".claude")) => {
            (present(i.checked_sub(2)) && present(next)).then_some(Layout::ClaudeWorktree)
        }
        ("worktrees", Some(".codex")) => present(next).then_some(Layout::CodexWorktree),
        ("worktrees", _) if present(next) && job(i + 2) => Some(Layout::HubJob),
        ("worktrees", _) => (present(before) && present(next)).then_some(Layout::Nested),
        ("jobs", _) => (present(before)
            && parts
                .get(i + 1)
                .is_some_and(|number| valid_work_item_number(number)))
        .then_some(Layout::Nested),
        _ => None,
    }
}

// The name the heuristic matches a gone folder by: its outermost recognised layout's checkout,
// whatever lies nested inside, else its basename.
fn checkout_name(path: &str) -> &str {
    let parts: Vec<&str> = path.split('/').collect();
    (0..parts.len())
        .find_map(|i| {
            layout(&parts, i).map(|layout| match layout {
                Layout::ClaudeWorktree => parts[i - 2],
                Layout::CodexWorktree => parts
                    .get(i + 2)
                    .copied()
                    .filter(|name| !name.is_empty())
                    .unwrap_or(parts[i + 1]),
                Layout::HubJob => parts[i + 1],
                Layout::Nested => parts[i - 1],
            })
        })
        .unwrap_or_else(|| basename(path))
}

// The deepest folder that holds a path's checkout and no other repository's: a Codex worktree's
// `.codex/worktrees/<id>`, or a hub's `<h>/worktrees/<p>` holding `job-<N>`.
fn container(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('/').collect();
    (0..parts.len())
        .rev()
        .find_map(|i| match layout(&parts, i) {
            Some(Layout::CodexWorktree | Layout::HubJob) => Some(parts[..i + 2].join("/")),
            _ => None,
        })
}

fn basename(folder: &str) -> &str {
    let folder = folder.trim_end_matches('/');
    folder.rsplit_once('/').map_or(folder, |(_, name)| name)
}

// The (working directory, repository) pairs the `remote` rule resolved among these rows.
pub(super) fn known_remotes<'a>(
    rows: impl IntoIterator<Item = &'a UsageRow>,
) -> Vec<(String, String)> {
    rows.into_iter()
        .filter(|row| row.repository_rule == RepositoryRule::Remote)
        .filter_map(|row| Some((row.working_directory.clone(), row.repository.clone()?)))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests;
