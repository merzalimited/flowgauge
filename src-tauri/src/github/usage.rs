// The Usage pull request list read: a repository's pull requests with the identity, lifecycle and
// branch facts Usage matches to its sessions, kept in the saved list `usage_list` owns so a repeat
// read asks only for what changed.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::engineering::read_pull_lifecycle;
use super::repository::read_installation_repositories;
use super::saved_sign_in::SavedSignIn;
use super::{
    begin_pull, classify_status, collect_connection, credential_in, github_instant, node_id,
    parse_connection_page, pick, post_project_query, pull_is_current, repository_node_id, rest_get,
    settle_project_fetch, str_field, usage_list, validate_repository_connection_response,
    ConnectionRead, GithubFailure, GithubProjectProgress, GithubRepositoryChoice, GithubSession,
    PullCtx, RepoPath, RepositoryConnectionIdentity, SavedIssue, JS_SAFE_INTEGER,
};
use crate::diagnostics::event_line;
use crate::sync::lock_field;
use crate::time::now_ms;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsagePullRequestRead {
    pub(super) repository: GithubRepositoryChoice,
    pub(super) default_branch: Option<String>,
    pub(super) read_at: String,
    pub(super) pull_requests: Vec<UsagePullRequest>,
}

// The saved list with the login it was saved under, which the page names when it shows the list offline.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSavedPullRequests {
    pub(super) login: String,
    pub(super) read: UsagePullRequestRead,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UsagePullRequest {
    id: String,
    number: u64,
    title: String,
    state: String,
    is_draft: bool,
    created_at: String,
    closed_at: Option<String>,
    merged_at: Option<String>,
    head_ref_name: String,
    head_repository: Option<UsageHeadRepository>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UsageHeadRepository {
    id: String,
    name_with_owner: String,
}

const USAGE_PULL_REQUESTS_QUERY: &str =
    "query UsagePullRequests($repositoryId:ID!,$cursor:String) { \
  node(id:$repositoryId) { ... on Repository { id nameWithOwner \
  pullRequests(first:100,after:$cursor,states:[OPEN,CLOSED,MERGED], \
  orderBy:{field:CREATED_AT,direction:ASC}) { totalCount pageInfo { hasNextPage endCursor } \
  nodes { id number title state isDraft createdAt closedAt mergedAt \
  headRefName headRepository { id nameWithOwner } } } } } }";

// The probe: the first page of the same pull requests, most recently updated first, each with the
// time GitHub last updated it.
const USAGE_PULL_REQUESTS_CHANGED_QUERY: &str =
    "query UsagePullRequestsChanged($repositoryId:ID!) { \
  node(id:$repositoryId) { ... on Repository { id nameWithOwner \
  pullRequests(first:100,states:[OPEN,CLOSED,MERGED], \
  orderBy:{field:UPDATED_AT,direction:DESC}) { totalCount pageInfo { hasNextPage endCursor } \
  nodes { id number title state isDraft createdAt closedAt mergedAt updatedAt \
  headRefName headRepository { id nameWithOwner } } } } } }";

// `usage_list` is the database the saved list is in, None when Tauri cannot name the app data
// folder.
pub(super) async fn usage_pull_requests_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    usage_list: Option<&Path>,
    installation_id: u64,
    repository_id: &str,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<UsagePullRequestRead, GithubFailure> {
    if installation_id == 0
        || installation_id > JS_SAFE_INTEGER
        || repository_node_id(&json!(repository_id)).is_none()
    {
        return Err(GithubFailure::BadRepositoryRef);
    }
    let ctx = begin_pull(client, api_base, state, on_progress).await?;
    let outcome = usage_pull_requests_body(&ctx, usage_list, installation_id, repository_id).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("usage_pull_requests", result.as_ref().err());
    result
}

async fn usage_pull_requests_body(
    ctx: &PullCtx<'_>,
    usage_list: Option<&Path>,
    installation_id: u64,
    repository_id: &str,
) -> Result<UsagePullRequestRead, GithubFailure> {
    let selected = read_installation_repositories(ctx, installation_id)
        .await?
        .into_iter()
        .find(|r| r.id == repository_id)
        .ok_or(GithubFailure::RepositoryUnreadable)?;
    let repo_path = RepoPath::new(&selected.name_with_owner).ok_or(GithubFailure::BadPage)?;
    let (status, headers, body) = rest_get(ctx, &repo_path.metadata()).await?;
    classify_status(status, &headers)?;
    let id = repository_node_id(&body["node_id"]).ok_or(GithubFailure::BadPage)?;
    let name = str_field(&body, "full_name").ok_or(GithubFailure::BadPage)?;
    RepoPath::new(name).ok_or(GithubFailure::BadPage)?;
    if id != selected.id || name != selected.name_with_owner {
        return Err(GithubFailure::InconsistentInventory);
    }
    let default_branch = str_field(&body, "default_branch")
        .filter(|branch| !branch.is_empty())
        .ok_or(GithubFailure::BadPage)?
        .to_string();
    let expected = RepositoryConnectionIdentity {
        id: selected.id.clone(),
        name_with_owner: selected.name_with_owner.clone(),
    };
    let vars = json!({"repositoryId":selected.id});
    let (data, _) = post_project_query(ctx, USAGE_PULL_REQUESTS_CHANGED_QUERY, &vars).await?;
    validate_repository_connection_response(&data, &expected)?;
    let probe = parse_connection_page(pick(&data, &["node", "pullRequests"]))?;
    let changed = probe
        .nodes
        .iter()
        .map(|node| {
            let updated_at = github_instant(&node["updatedAt"]).ok_or(GithubFailure::BadPage)?;
            Ok((updated_at, read_usage_pull_request(node)?))
        })
        .collect::<Result<Vec<_>, GithubFailure>>()?;
    // GitHub's own time, so the next probe is compared with GitHub's times alone.
    let high_water = changed.first().map(|(at, _)| at.to_string());
    let saved = usage_list.map(usage_list::load_usage_list);
    let now = u64::try_from(now_ms()).unwrap_or(0);
    let base = match &saved {
        Some(Ok(Some(list))) => usage_list::usable_base(list, &ctx.login, &selected, now),
        _ => None,
    };
    // The probe settles the read: it is the whole list, or it brings a usable saved list up to
    // date, or else every pull request is read again in creation order.
    let settled = if probe.next_cursor.is_none() && changed.len() as u64 == probe.total {
        let pulls: Vec<_> = changed.into_iter().map(|(_, pull)| pull).collect();
        distinct_pull_requests(&pulls).then_some(("page", pulls, now))
    } else {
        base.and_then(|(base_high_water, base_full_read_ms, base_pulls)| {
            merge_changes(base_pulls, &base_high_water, changed, probe.total)
                .map(|pulls| ("delta", pulls, base_full_read_ms))
        })
    };
    let (settled, mut pull_requests, full_read_ms) = match settled {
        Some(settled) => settled,
        None => {
            let connection = ConnectionRead {
                query: USAGE_PULL_REQUESTS_QUERY,
                path: &["node", "pullRequests"],
                phase: Some("pull-requests"),
                identity: node_id,
                expected_repository: Some(expected),
            };
            let nodes = collect_connection(ctx, &connection, &vars, None).await?;
            let mut pulls = Vec::with_capacity(nodes.len());
            let mut numbers = std::collections::HashSet::new();
            for node in &nodes {
                ctx.guard()?;
                let pull = read_usage_pull_request(node)?;
                if !numbers.insert(pull.number) {
                    return Err(GithubFailure::InconsistentInventory);
                }
                pulls.push(pull);
            }
            ("full", pulls, now)
        }
    };
    pull_requests.sort_by_key(|pull| pull.number);
    ctx.guard()?;
    let read = UsagePullRequestRead {
        repository: selected,
        default_branch: Some(default_branch),
        read_at: ctx.started_at.clone(),
        pull_requests,
    };
    let save = usage_list.map_or("no-folder", |path| {
        store_usage_list_if_current(ctx, path, &read, high_water.as_deref(), full_read_ms)
    });
    let file = match saved {
        Some(Err(issue)) => format!(" file={}", issue.label()),
        _ => String::new(),
    };
    log::info!(
        "{}",
        event_line(
            "github usage list",
            &format!("read={settled} save={save}{file}")
        )
    );
    Ok(read)
}

// No two pull requests share an id or a number.
fn distinct_pull_requests(pulls: &[UsagePullRequest]) -> bool {
    let mut ids = std::collections::HashSet::new();
    let mut numbers = std::collections::HashSet::new();
    pulls
        .iter()
        .all(|pull| ids.insert(pull.id.as_str()) && numbers.insert(pull.number))
}

// The saved list brought up to date by the probe's pull requests, newest change first, or None
// when the probe may not hold every change since the saved high-water mark. It holds them all only
// when it is in GitHub's order and reaches back past the mark, so a pull request changed in the
// mark's own second is on it too. Never a second page: a pull request updated during a walk by
// update time moves to the front, behind the cursor, and would be missed unseen.
fn merge_changes(
    base: Vec<UsagePullRequest>,
    high_water: &str,
    changed: Vec<(&str, UsagePullRequest)>,
    total: u64,
) -> Option<Vec<UsagePullRequest>> {
    let (oldest, _) = changed.last()?;
    let reaches_past_mark = *oldest < high_water;
    let newest_first = changed.windows(2).all(|pair| pair[0].0 >= pair[1].0);
    if !(reaches_past_mark && newest_first) {
        return None;
    }
    let changed_ids: std::collections::HashSet<String> =
        changed.iter().map(|(_, pull)| pull.id.clone()).collect();
    let mut merged: Vec<_> = changed.into_iter().map(|(_, pull)| pull).collect();
    merged.extend(
        base.into_iter()
            .filter(|pull| !changed_ids.contains(&pull.id)),
    );
    (merged.len() as u64 == total && distinct_pull_requests(&merged)).then_some(merged)
}

// The Usage pull request list saved for this repository, which the page shows while it reads the
// list again. With a session, only a list saved under the signed-in login is returned. With none, the
// list is returned under its own login unless GitHub ended the saved sign-in or Disconnect
// forgot it (or is forgetting it), which answers not-connected: the same split as the page's start
// modes (githubSavedPullStart). That covers a saved sign-in the start could not check or never had,
// and a remembered one whose session a revoked check dropped before the page reloaded. A corrupt
// list is never returned, and a database that is busy or cannot be read is a failure, never an
// absent list. The sign-in and the list are taken under one hold of the lock a disconnect clears the
// list under, so a lookup either finishes before Disconnect or returns not-connected. The log line
// names which, and the saved sign-in on the no-session path, never the login or the repository.
pub(super) fn usage_saved_impl(
    state: &GithubSession,
    path: Option<&Path>,
    repository: &str,
) -> Result<Option<UsageSavedPullRequests>, GithubFailure> {
    let mut cell = lock_field(&state.cell);
    let offline = cell.current.is_none()
        && !matches!(
            cell.saved,
            SavedSignIn::Ended
                | SavedSignIn::Forgotten
                | SavedSignIn::ForgetPending
                | SavedSignIn::ForgetFailed
        );
    let login = if offline {
        None
    } else {
        Some(credential_in(&mut cell)?.1)
    };
    let (lookup, answer) = match path.map(usage_list::load_usage_list) {
        None | Some(Ok(None)) => ("absent", Ok(None)),
        Some(Err(issue)) => (
            issue.label(),
            match issue {
                SavedIssue::Corrupt => Ok(None),
                SavedIssue::Busy => Err(GithubFailure::SavedDataBusy),
                SavedIssue::Unreadable => Err(GithubFailure::SavedDataUnreadable),
            },
        ),
        Some(Ok(Some(list))) => {
            let login = login.as_deref().unwrap_or(&list.login);
            match usage_list::saved_read(&list, login, repository) {
                Some(read) => (
                    "found",
                    Ok(Some(UsageSavedPullRequests {
                        login: list.login,
                        read,
                    })),
                ),
                None if list.login != login => ("other-sign-in", Ok(None)),
                None => ("absent", Ok(None)),
            }
        }
    };
    let sign_in = if offline {
        format!(
            " sign-in={}",
            serde_json::to_string(&cell.saved)
                .expect("a unit variant serialises to its name")
                .trim_matches('"')
        )
    } else {
        String::new()
    };
    log::info!(
        "{}",
        event_line("github usage list", &format!("lookup={lookup}{sign_in}"))
    );
    answer
}

pub(super) fn read_usage_pull_request(node: &Value) -> Result<UsagePullRequest, GithubFailure> {
    let pull = read_pull_lifecycle(node)?;
    let title = str_field(node, "title").ok_or(GithubFailure::BadPage)?;
    let head_ref_name = str_field(node, "headRefName")
        .filter(|branch| !branch.is_empty())
        .ok_or(GithubFailure::BadPage)?;
    let head_repository = match node.get("headRepository") {
        Some(Value::Null) => None,
        Some(head) => {
            let id = repository_node_id(&head["id"]).ok_or(GithubFailure::BadPage)?;
            let name = str_field(head, "nameWithOwner").ok_or(GithubFailure::BadPage)?;
            RepoPath::new(name).ok_or(GithubFailure::BadPage)?;
            Some(UsageHeadRepository {
                id: id.into(),
                name_with_owner: name.into(),
            })
        }
        None => return Err(GithubFailure::BadPage),
    };
    Ok(UsagePullRequest {
        id: pull.id.into(),
        number: pull.number,
        title: title.into(),
        state: pull.state.into(),
        is_draft: pull.is_draft,
        created_at: pull.created_at.into(),
        closed_at: pull.closed_at.map(str::to_string),
        merged_at: pull.merged_at.map(str::to_string),
        head_ref_name: head_ref_name.into(),
        head_repository,
    })
}

// The saved Usage pull request list, written only while the read is current under the lock a
// disconnect clears the list under; a read that is not current writes nothing.
fn store_usage_list_if_current(
    ctx: &PullCtx<'_>,
    path: &Path,
    read: &UsagePullRequestRead,
    high_water: Option<&str>,
    full_read_ms: u64,
) -> &'static str {
    let cell = lock_field(&ctx.state.cell);
    if !pull_is_current(&cell, ctx.state, ctx.epoch, ctx.generation) {
        return "not-current";
    }
    match usage_list::write_usage_list(path, &ctx.login, read, high_water, full_read_ms) {
        Ok(true) => "written",
        Ok(false) => "oversize",
        Err(_) => "unwritable",
    }
}

#[cfg(test)]
mod tests;
