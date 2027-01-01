use super::checks::{LimitClock, CI_LANES};
use super::estimate::{estimate_fetch_impl, GithubRepositoryEstimate};
use super::project::{
    cancel_project_pull, project_ci_fetch_impl, project_fetch_impl, project_merged_fetch_impl,
    GithubProjectCiRead, GithubProjectMergedRead, GithubProjectProgress, GithubProjectRead,
};
use super::requests::{API_BASE, LOGIN_BASE};
use super::saved_sign_in::{restore_once, retry_restore, SavedSignIn, STORE_WAIT};
use super::sign_in::{
    cancel_impl, check_impl, device_begin_impl, device_wait_impl, disconnect_impl,
    session_status_impl, Connected, DeviceBegin, SessionStatus, WallClock,
};
use super::{
    ci_retry_impl, desktop_db, engineering_flow_fetch_impl, project_engineering_fetch_impl,
    repositories_fetch_impl, repositories_impl, repository_ci_fetch_impl, repository_fetch_impl,
    repository_merged_fetch_impl, usage_pull_requests_impl, usage_saved_impl, CiCacheNote,
    CiEvidence, CiPermissions, CiUpdate, EngineeringFlowRead, GithubCiRetry, GithubFailure,
    GithubRepositoriesFailure, GithubRepositoriesRead, GithubRepositoryChoice,
    GithubRepositoryCiRead, GithubRepositoryMergedRead, GithubRepositoryRead, GithubRepositoryRef,
    GithubSession, UsagePullRequestRead, UsageSavedPullRequests,
};

use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

use crate::diagnostics::event_line;
use crate::http::http_client;

// The diagnostics log carries numbers and outcome kinds only: never the codes, the token or the
// login. These two builders are the only route from a result to a log line, and the log test
// drives them, not the commands, which need a Tauri `State` only a built app supplies.
fn begin_detail(r: &Result<DeviceBegin, GithubFailure>) -> String {
    match r {
        Ok(b) => format!(
            "ok interval={} expires_in={} browser_opened={}",
            b.interval, b.expires_in, b.browser_opened
        ),
        Err(e) => e.to_string(),
    }
}

// Counts and the outcome kind only: never a title, a repository, a label, an account, or the
// reference the user pasted.
pub(super) fn project_detail(r: &Result<GithubProjectRead, GithubFailure>) -> String {
    match r {
        Ok(p) => format!(
            "ok items={} issues={} archived={} status_options={} status_events={} \
             foreign_project_events={} unreadable_closing_prs={} unrecorded_status={}",
            p.items.len(),
            p.items.iter().filter(|i| i.issue.is_some()).count(),
            p.items.iter().filter(|i| i.is_archived).count(),
            p.status_field.as_ref().map_or(0, |f| f.options.len()),
            p.items
                .iter()
                .filter_map(|i| i.issue.as_ref())
                .map(|i| i.status_events.len())
                .sum::<usize>(),
            p.foreign_project_events,
            p.unreadable_closing_prs,
            p.items.iter().filter(|i| i.unrecorded_status).count(),
        ),
        Err(e) => e.to_string(),
    }
}

// Counts and kinds only, like the read's line: never which pull requests or when the budget
// comes back.
pub(super) fn ci_retry_detail(r: &Result<GithubCiRetry, GithubFailure>) -> String {
    match r {
        Ok(retry) => format!(
            "ok updates={} {} {} {}",
            retry.updates.len(),
            permissions_detail(&retry.ci_permissions),
            ci_kinds_detail(retry.updates.iter().map(|update| update.ci.as_ref())),
            ci_cache_detail(&retry.ci_cache)
        ),
        Err(e) => e.to_string(),
    }
}

// The same counts and kinds for a repository's CI read.
pub(super) fn repository_ci_detail(r: &Result<GithubRepositoryCiRead, GithubFailure>) -> String {
    match r {
        Ok(read) => ci_updates_detail(&read.updates, &read.ci_cache),
        Err(e) => e.to_string(),
    }
}

// The merged stage of a Project read: each distinct closing pull request once, how many revert
// references it found or could not read, the permissions, and how many pull requests each CI
// route will read.
pub(super) fn project_merged_detail(r: &Result<GithubProjectMergedRead, GithubFailure>) -> String {
    match r {
        Ok(read) => format!(
            "ok updates={} reverts={} unreadable_revert_refs={} revert_refs_capped={} {} \
             ci_route_actions={} ci_route_fallback={}",
            read.updates.len(),
            read.updates
                .iter()
                .filter_map(|update| update.reverts.as_ref())
                .flatten()
                .map(|revert| &revert.id)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            read.updates
                .iter()
                .filter(|update| update.reverts.is_none())
                .count(),
            read.updates
                .iter()
                .filter(|update| update.reverts_capped)
                .count(),
            permissions_detail(&read.ci_permissions),
            read.ci_route_actions,
            read.ci_route_fallback
        ),
        Err(e) => e.to_string(),
    }
}

// The CI stage of a Project read, counted as a repository's CI read is.
pub(super) fn project_ci_detail(r: &Result<GithubProjectCiRead, GithubFailure>) -> String {
    match r {
        Ok(read) => ci_updates_detail(&read.updates, &read.ci_cache),
        Err(e) => e.to_string(),
    }
}

fn ci_updates_detail(updates: &[CiUpdate], ci_cache: &CiCacheNote) -> String {
    format!(
        "ok updates={} {} {}",
        updates.len(),
        ci_kinds_detail(updates.iter().map(|update| update.ci.as_ref())),
        ci_cache_detail(ci_cache)
    )
}

fn permissions_detail(permissions: &CiPermissions) -> String {
    match permissions {
        CiPermissions::Read {
            checks_missing,
            actions_missing,
            statuses_missing,
        } => format!(
            "checks_missing={} actions_missing={} statuses_missing={}",
            checks_missing.len(),
            actions_missing.len(),
            statuses_missing.len()
        ),
        CiPermissions::Unreadable { unreadable } => {
            format!("ci_permissions_unreadable={unreadable}")
        }
    }
}

// How many of these verdicts are of each kind.
fn ci_kinds_detail<'a>(evidence: impl Iterator<Item = Option<&'a CiEvidence>>) -> String {
    let kinds: Vec<&str> = evidence.flatten().map(CiEvidence::kind).collect();
    [
        "counted",
        "nochecks",
        "incomplete",
        "forcepushednoactions",
        "forcepushedotherreporter",
        "capped",
        "unreadable",
        "budgetexhausted",
    ]
    .map(|kind| {
        let count = kinds.iter().filter(|k| **k == kind).count();
        format!("ci_{kind}={count}")
    })
    .join(" ")
}

fn ci_cache_detail(note: &CiCacheNote) -> String {
    let load = note
        .load
        .map_or_else(String::new, |issue| format!(" ci_cache={}", issue.label()));
    let save = if note.unwritable {
        " ci_cache=unwritable"
    } else {
        ""
    };
    format!("ci_cached={}{load}{save}", note.cached)
}

fn connected_detail(r: &Result<Connected, GithubFailure>) -> String {
    match r {
        Ok(c) => format!("ok {}", saved_detail(c.saved)),
        Err(e) => e.to_string(),
    }
}

// `saved=<value>`, the value as the page receives it.
fn saved_detail(saved: SavedSignIn) -> String {
    format!(
        "saved={}",
        serde_json::to_string(&saved)
            .expect("a unit variant serialises to its name")
            .trim_matches('"')
    )
}

#[tauri::command]
pub async fn github_device_begin(
    app: tauri::AppHandle,
    state: State<'_, GithubSession>,
) -> Result<DeviceBegin, GithubFailure> {
    use tauri_plugin_opener::OpenerExt;
    let r = match http_client() {
        Ok(client) => {
            device_begin_impl(&client, LOGIN_BASE, state.inner(), |url| {
                app.opener().open_url(url, None::<&str>).is_ok()
            })
            .await
        }
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!("{}", event_line("github device begin", &begin_detail(&r)));
    r
}

#[tauri::command]
pub async fn github_device_wait(
    state: State<'_, GithubSession>,
) -> Result<Connected, GithubFailure> {
    let r = match http_client() {
        Ok(client) => {
            device_wait_impl(&client, LOGIN_BASE, API_BASE, state.inner(), &WallClock).await
        }
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!(
        "{}",
        event_line("github device wait", &connected_detail(&r))
    );
    r
}

#[tauri::command]
pub fn github_cancel(state: State<'_, GithubSession>) {
    cancel_impl(state.inner());
    log::info!("{}", event_line("github cancel", ""));
}

// The first status read of a run restores the saved sign-in before it answers.
#[tauri::command]
pub async fn github_session_status(
    state: State<'_, GithubSession>,
) -> Result<SessionStatus, GithubFailure> {
    let client = http_client().map_err(|_| GithubFailure::ClientInit)?;
    restore_once(&client, API_BASE, state.inner()).await;
    Ok(session_status_impl(state.inner()))
}

// Retry a saved sign-in whose restore could not reach GitHub; answers null, making no request, for
// any other state.
#[tauri::command]
pub async fn github_session_retry(
    state: State<'_, GithubSession>,
) -> Result<Option<SessionStatus>, GithubFailure> {
    let client = http_client().map_err(|_| GithubFailure::ClientInit)?;
    Ok(retry_restore(&client, API_BASE, state.inner())
        .await
        .then(|| session_status_impl(state.inner())))
}

#[tauri::command]
pub async fn github_check(state: State<'_, GithubSession>) -> Result<Connected, GithubFailure> {
    let r = match http_client() {
        Ok(client) => check_impl(&client, API_BASE, state.inner()).await,
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!("{}", event_line("github check", &connected_detail(&r)));
    r
}

#[tauri::command]
pub async fn github_repositories(
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    state: State<'_, GithubSession>,
) -> Result<Vec<GithubRepositoryChoice>, GithubFailure> {
    repositories_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        &|p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

#[tauri::command]
pub async fn github_repositories_fetch(
    repositories: Vec<GithubRepositoryRef>,
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    state: State<'_, GithubSession>,
) -> Result<GithubRepositoriesRead, GithubRepositoriesFailure> {
    repositories_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        &repositories,
        &|p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

// The time and allowance range a load of the same 1 to 100 repositories could take, read before
// the load starts. It takes no pull slot, so a read still running stays current.
#[tauri::command]
pub async fn github_repository_estimate(
    repositories: Vec<GithubRepositoryRef>,
    state: State<'_, GithubSession>,
) -> Result<GithubRepositoryEstimate, GithubRepositoriesFailure> {
    estimate_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        &repositories,
    )
    .await
}

// The pull request review and change read the page asks for once the issue read of the same 1 to
// 100 repositories has answered.
#[tauri::command]
pub async fn github_engineering_flow_fetch(
    repositories: Vec<GithubRepositoryRef>,
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    state: State<'_, GithubSession>,
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    engineering_flow_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        &repositories,
        &|p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

#[tauri::command]
pub async fn github_repository_fetch(
    installation_id: u64,
    repository_id: String,
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    state: State<'_, GithubSession>,
) -> Result<GithubRepositoryRead, GithubFailure> {
    repository_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        installation_id,
        &repository_id,
        &|p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

#[tauri::command]
pub async fn github_usage_pull_requests(
    installation_id: u64,
    repository_id: String,
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    app: tauri::AppHandle,
    state: State<'_, GithubSession>,
) -> Result<UsagePullRequestRead, GithubFailure> {
    usage_pull_requests_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        desktop_db_file(&app).as_deref(),
        installation_id,
        &repository_id,
        &|p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

// The Usage pull request list saved for `repository`, the name the page holds, under the
// connected login, or with no session under the list's own login in the saved sign-in states
// usage_saved_impl lists.
#[tauri::command]
pub async fn github_usage_saved_pull_requests<R: tauri::Runtime>(
    repository: String,
    app: tauri::AppHandle<R>,
    state: State<'_, GithubSession>,
) -> Result<Option<UsageSavedPullRequests>, GithubFailure> {
    usage_saved_impl(state.inner(), desktop_db_file(&app).as_deref(), &repository)
}

// Load one organisation Project. `projectRef` from the page is the board address the user
// pasted: identification only, parsed here into the owner and number that travel as variables to
// the one fixed endpoint. `onProgress` is a Tauri channel the load reports phases and counts on.
#[tauri::command]
pub async fn github_project_fetch(
    project_ref: String,
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    state: State<'_, GithubSession>,
) -> Result<GithubProjectRead, GithubFailure> {
    let r = match http_client() {
        Ok(client) => {
            project_fetch_impl(&client, API_BASE, state.inner(), &project_ref, &|p| {
                // A page that has navigated away leaves no channel to report on; the load's
                // own result is what the card waits for, so a dead channel never fails it.
                let _ = on_progress.send(p);
            })
            .await
        }
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!(
        "{}",
        event_line("github project fetch", &project_detail(&r))
    );
    r
}

// Read the merged closing pull requests the last Project read left, with their reverts and the CI
// evidence each is owed. The page supplies nothing: what to read is what this process holds.
#[tauri::command]
pub async fn github_project_merged_fetch(
    state: State<'_, GithubSession>,
) -> Result<GithubProjectMergedRead, GithubFailure> {
    let r = match http_client() {
        Ok(client) => project_merged_fetch_impl(&client, API_BASE, state.inner()).await,
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!(
        "{}",
        event_line("github project merged fetch", &project_merged_detail(&r))
    );
    r
}

// The pull request review and change read of the repositories the last Project read's items live
// in, which the page asks for once the merged read has answered. The page supplies only the channel
// progress arrives on: what to read is what this process holds.
#[tauri::command]
pub async fn github_project_engineering_fetch(
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    state: State<'_, GithubSession>,
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    project_engineering_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        &|p| {
            let _ = on_progress.send(p);
        },
    )
    .await
}

// Read the CI evidence the last Project merged read left owed, in its order. The page supplies
// only the channel each result arrives on: what to read is what this process holds.
#[tauri::command]
pub async fn github_project_ci_fetch(
    on_results: tauri::ipc::Channel<Vec<CiUpdate>>,
    app: tauri::AppHandle,
    state: State<'_, GithubSession>,
) -> Result<GithubProjectCiRead, GithubFailure> {
    let r = match http_client() {
        Ok(client) => {
            project_ci_fetch_impl(
                &client,
                API_BASE,
                state.inner(),
                desktop_db_file(&app).as_deref(),
                &|updates| {
                    // As on a read, a dead channel never fails it.
                    let _ = on_results.send(updates);
                },
            )
            .await
        }
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!(
        "{}",
        event_line("github project ci fetch", &project_ci_detail(&r))
    );
    r
}

// Read again the merged closing pull requests the last Project read or retry left owed when the
// REST budget ran out. The page supplies only the channel the retry reports on: what to read is
// the pending set this process holds.
#[tauri::command]
pub async fn github_ci_retry(
    on_progress: tauri::ipc::Channel<GithubProjectProgress>,
    app: tauri::AppHandle,
    state: State<'_, GithubSession>,
) -> Result<GithubCiRetry, GithubFailure> {
    let r = match http_client() {
        Ok(client) => {
            ci_retry_impl(
                &client,
                API_BASE,
                state.inner(),
                desktop_db_file(&app).as_deref(),
                &|p| {
                    // As on a read, a dead channel never fails the retry.
                    let _ = on_progress.send(p);
                },
            )
            .await
        }
        Err(_) => Err(GithubFailure::ClientInit),
    };
    log::info!("{}", event_line("github ci retry", &ci_retry_detail(&r)));
    r
}

// Read the merged pull requests the last repository read left, with their reverts and the CI
// evidence each is owed. The page supplies nothing: what to read is what this process holds.
#[tauri::command]
pub async fn github_repository_merged_fetch(
    state: State<'_, GithubSession>,
) -> Result<GithubRepositoryMergedRead, GithubFailure> {
    repository_merged_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
    )
    .await
}

// Read the CI evidence the last merged read left owed, newest merge first. The page supplies
// only the channel each result arrives on: what to read is what this process holds.
#[tauri::command]
pub async fn github_repository_ci_fetch(
    on_results: tauri::ipc::Channel<Vec<CiUpdate>>,
    app: tauri::AppHandle,
    state: State<'_, GithubSession>,
) -> Result<GithubRepositoryCiRead, GithubFailure> {
    let r = repository_ci_fetch_impl(
        &http_client().map_err(|_| GithubFailure::ClientInit)?,
        API_BASE,
        state.inner(),
        desktop_db_file(&app).as_deref(),
        &|updates| {
            let _ = on_results.send(updates);
        },
        // A plain sleep: the read itself ends the wait on a stop or a newer load.
        LimitClock::real(&|wait| {
            Box::pin(async move {
                tokio::time::sleep(wait).await;
                Ok(())
            })
        }),
        CI_LANES,
    )
    .await;
    log::info!(
        "{}",
        event_line("github repository ci fetch", &repository_ci_detail(&r))
    );
    r
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum GithubLoadKind {
    Project,
    Repository,
    UsagePullRequests,
    UsagePullRequestsSaved,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum GithubLoadOutcome {
    Committed,
    Cancelled,
    Superseded,
    NotCommitted,
    Failed,
}

// How long the page's load of one kind took, start to the synchronous render, and how it ended.
// The page names no repository, login or error, so the line carries none.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubLoadReport {
    kind: GithubLoadKind,
    outcome: GithubLoadOutcome,
    total_ms: u64,
}

fn load_line(report: &GithubLoadReport) -> String {
    let kind = match report.kind {
        GithubLoadKind::Project => "project",
        GithubLoadKind::Repository => "repository",
        GithubLoadKind::UsagePullRequests => "usage-pull-requests",
        GithubLoadKind::UsagePullRequestsSaved => "usage-pull-requests-saved",
    };
    let outcome = match report.outcome {
        GithubLoadOutcome::Committed => "committed",
        GithubLoadOutcome::Cancelled => "cancelled",
        GithubLoadOutcome::Superseded => "superseded",
        GithubLoadOutcome::NotCommitted => "not-committed",
        GithubLoadOutcome::Failed => "failed",
    };
    event_line(
        "github load",
        &format!("kind={kind} outcome={outcome} total_ms={}", report.total_ms),
    )
}

#[tauri::command]
pub fn github_load_report(report: GithubLoadReport) {
    log::info!("{}", load_line(&report));
}

#[tauri::command]
pub fn github_project_cancel(state: State<'_, GithubSession>) {
    cancel_project_pull(state.inner());
    log::info!("{}", event_line("github project cancel", ""));
}

// What Disconnect answers the page: the saved sign-in's state and what it could not remove,
// None when the worker had not said within STORE_WAIT.
#[derive(Serialize)]
pub struct GithubDisconnected {
    saved: SavedSignIn,
    unremoved: Option<Vec<&'static str>>,
}

// Disconnect waits on the secure store, so it runs off the main thread and answers within
// STORE_WAIT; a store that answers later still settles `saved` for the next status read.
#[tauri::command]
pub async fn github_disconnect<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> GithubDisconnected {
    let worker = app.clone();
    let disconnecting = tauri::async_runtime::spawn_blocking(move || {
        disconnect_impl(
            worker.state::<GithubSession>().inner(),
            worker.path().app_data_dir().ok().as_deref(),
        )
    });
    // A worker still waiting on the store has not said what it removed.
    let unremoved = match tokio::time::timeout(STORE_WAIT, disconnecting).await {
        Ok(Ok(files)) => Some(files),
        _ => None,
    };
    let saved = session_status_impl(app.state::<GithubSession>().inner()).saved;
    let files = unremoved.as_ref().map_or_else(
        || "files=unreported".to_owned(),
        |files| {
            files
                .iter()
                .map(|file| format!("{file}=unremovable"))
                .collect::<Vec<_>>()
                .join(" ")
        },
    );
    let detail = if files.is_empty() {
        saved_detail(saved)
    } else {
        format!("{files} {}", saved_detail(saved))
    };
    log::info!("{}", event_line("github disconnect", &detail));
    GithubDisconnected { saved, unremoved }
}

// The one fixed place the saved CI verdicts and the saved Usage pull request list live; None when
// Tauri cannot name the app data folder, which leaves nothing to reuse or show and a read unsaved.
fn desktop_db_file<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<std::path::PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(desktop_db::DB_FILE))
}

// Opens the saved GitHub data when the app starts, so the files an earlier version left are imported
// before anything reads or clears it. A failure is only logged: the next open that succeeds imports
// them. `closed` says the import is over, not that there was a file to import. The session keeps the
// path either way, so each sign-in can clear what another login saved there.
pub fn start_saved_data<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let session = app.state::<GithubSession>();
    let opened =
        desktop_db_file(app).map(|path| desktop_db::open(session.saved_data.get_or_init(|| path)));
    let outcome = match opened {
        Some(Ok(_)) => "closed",
        Some(Err(issue)) => issue.label(),
        None => "no-data-folder",
    };
    log::info!(
        "{}",
        event_line("github saved data", &format!("import={outcome}"))
    );
}

#[cfg(test)]
mod tests;
