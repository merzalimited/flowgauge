// GitHub connection: a read-only GitHub App user access token obtained with the OAuth device
// flow. Mirrors jira.rs and ai.rs: the shared redirects-off client (http.rs), a credential held
// in this process's memory that never goes back to page JS, a cooperative cancel bit, and log
// lines that carry an outcome kind and never a token, code, or login.
//
// The flow is the one the `gh` CLI uses: POST /login/device/code returns a short user code and a
// device code; the user types the user code at github.com/login/device; this process polls
// POST /login/oauth/access_token at the interval GitHub names until the grant is approved,
// refused, or the code expires. No client secret exists for device flow, so the Client ID in
// `sign_in.rs` is a public identifier: it grants nothing by itself, and the grant is bound to the
// user's approval on GitHub plus the app's installation.
//
// Custody: the refresh token GitHub returns beside the 8-hour access token is kept in memory and,
// where the OS secure store answers, saved there as the one stored value (`saved_sign_in.rs`), so
// the next start trades it for a new pair with no device code. The access token and the login are
// never stored. Disconnect is local (the token is dropped); revoking the grant itself is done in
// GitHub's settings, and the card says so.
//
// Egress uses fixed endpoints on two hosts; no command takes a host, URL or base, and the
// byte guard pins that boundary. Project and repository issues share the GraphQL endpoint.
// Installed repositories are listed under /user/installations by a validated installation id;
// the page selects identities, never destinations. CI evidence reads use repository segments
// checked by `RepoPath`, which also supplies the fixed repository metadata path for Usage.
// REST collections are paged by number; a next-page URL GitHub supplies is never requested.
//
// One shared cancel bit, like jira.rs: a fresh begin clears it, so a wait that an earlier cancel
// or disconnect superseded may keep polling until its 15-minute deadline. It can never install a
// token (the epoch guard refuses it), so the cost is a wasted poll, never a custody break.

pub(crate) mod cache;
mod changes;
mod checks;
mod ci;
mod commands;
pub(crate) mod desktop_db;
mod engineering;
mod estimate;
mod failure;
mod graphql;
mod installations;
pub(crate) mod project;
mod repository;
mod requests;
mod rest_path;
mod saved_file;
mod saved_sign_in;
mod sign_in;
mod timelines;
mod usage;
pub(crate) mod usage_list;

// main.rs registers the commands at `github::<command>`; only a glob re-export carries the
// hidden items `#[tauri::command]` generates beside each.
pub use commands::*;

use checks::{
    ci_retry_impl, ci_route, parse_draft_event_nodes, parse_pull_head, read_ci_permissions,
    read_ci_saved, read_pull_commits, remember_ci_pending, CiEvidence, CiPending, CiPermissions,
    CiReader, CiRoute, CiStop, CiSubject, CiUpdate, GithubCiRetry, LimitClock, OnRateLimit,
    PullHead,
};
use desktop_db::SavedIssue;
use engineering::{
    engineering_flow_fetch_impl, project_engineering_fetch_impl, EngineeringFlowRead,
};
use failure::GithubFailure;
use graphql::{
    classify_query_errors, collect_connection, mark_tolerated, parse_connection_page, pick,
    walk_mut, with_cursor, CLOSING_PRS_KEY, DETAIL_PROGRESS_STEP, UNREADABLE_MARK,
};
use installations::{lacking, read_installations, INSTALLATIONS_PAGE_CAP};
use project::{
    start_project_pull, GithubProjectProgress, ProjectCiPending, ProjectEngineeringPending,
    ProjectMergedPending,
};
use repository::{
    repositories_fetch_impl, repositories_impl, repository_ci_fetch_impl, repository_fetch_impl,
    repository_merged_fetch_impl, GithubRepositoriesFailure, GithubRepositoriesRead,
    GithubRepositoryCiRead, GithubRepositoryMergedRead, GithubRepositoryRead, RepositoryCiPending,
    RepositoryMergedPending,
};
use requests::{
    admit_project_recovery, budget_reset, classify_status, debit_project_recovery, has_next_page,
    is_rest_rate_limit, post_github_query_response, post_project_query, project_budget_error,
    rate_limit_detail, rate_limit_kind, rate_limit_wait, read_repository_budget, rest_get,
    rest_send, ProjectRecoveryBudget, RepositoryBudget, ENGINEERING_REQUEST_CAP, LOGIN_BASE,
    RATE_LIMIT_RETRIES, REPOSITORY_REQUEST_CAP, REST_RESERVE,
};
use rest_path::{RepoPath, RestPath};
use saved_sign_in::{renew_if_due, GithubPersistence};
use sign_in::{
    credential_in, drop_current, remaining_secs, take_credential, PendingDevice, SessionCell,
};
use timelines::{
    apply_closing_evidence, merged_closing_reviews, parse_closing_prs, read_merged_pulls,
    read_timeline_page, read_timelines, ClosingPrReview, ClosingPrs, MergedPull, RevertRecord,
    ReviewEvidence, CLOSING_PRS_READ, ISSUE_TIMELINE_QUERY, TIMELINE_BATCH,
};
use usage::{
    usage_pull_requests_impl, usage_saved_impl, UsagePullRequestRead, UsageSavedPullRequests,
};

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::diagnostics::event_line;
use crate::http::{parse_numeric_header, unique_header_value};
use crate::sync::lock_field;
use crate::time::{iso_utc_from_epoch_ms, now_ms};

// A GitHub login is at most 39 characters of ASCII letters, digits and hyphens.
const MAX_LOGIN_LEN: usize = 39;
// A GitHub repository name is at most 100 characters.
const MAX_REPO_NAME_LEN: usize = 100;

#[derive(Default)]
pub struct GithubSession {
    // Shared with the store worker threads, which fence their verdicts on its epoch.
    cell: Arc<Mutex<SessionCell>>,
    pending: Mutex<Option<PendingDevice>>,
    cancel: AtomicBool,
    // The Project pull's own fences, separate from the device flow's: the bit a cancel or a
    // disconnect sets, and the generation a newer pull stamps so an older one cannot land behind
    // it. A pull also reads the auth epoch beside them, which is the credential's own fence.
    pull_cancel: AtomicBool,
    pull_generation: AtomicU64,
    // What the last read or retry left owed when the REST budget ran out, for github_ci_retry.
    ci_pending: Mutex<Option<CiPending>>,
    // What the last repository read left for github_repository_merged_fetch, and what that read
    // left for github_repository_ci_fetch. A pull's generation fences neither, so the engineering
    // flow read between the merged and CI reads leaves the CI slot in place.
    repository_merged_pending: Mutex<Option<RepositoryMergedPending>>,
    repository_ci_pending: Mutex<Option<RepositoryCiPending>>,
    // The same two stages of the last Project read, for github_project_merged_fetch and
    // github_project_ci_fetch.
    project_merged_pending: Mutex<Option<ProjectMergedPending>>,
    project_ci_pending: Mutex<Option<ProjectCiPending>>,
    // The repositories the last Project read's items live in, for github_project_engineering_fetch.
    project_engineering_pending: Mutex<Option<ProjectEngineeringPending>>,
    // The secure store and restore block, set once at start-up in the desktop app; None leaves the
    // sign-in for this run only.
    persistence: Mutex<Option<Arc<GithubPersistence>>>,
    // The database both at-rest caches live in, set once at start-up in the desktop app even when it
    // could not be opened then; a sign-in clears what another login saved there. Unset, it clears
    // nothing.
    saved_data: OnceLock<PathBuf>,
    // Whether this process has tried to restore the saved sign-in; held across the attempt so the
    // first status read waits for it.
    restore: tokio::sync::Mutex<bool>,
    // Held across a renewal, and across a check's who-am-i read, so a token is renewed once and
    // never while GitHub is judging it.
    renewal: tokio::sync::Mutex<()>,
}

fn u64_field(body: &Value, name: &str) -> Option<u64> {
    body.get(name).and_then(Value::as_u64)
}

fn str_field<'a>(body: &'a Value, name: &str) -> Option<&'a str> {
    body.get(name).and_then(Value::as_str)
}

// A GitHub account name: at most 39 characters of ASCII letters, digits and hyphens. The same
// shape answers "is this a login GitHub could have issued" for a who-am-i read and for the owner
// named in a pasted Project reference.
fn valid_login(login: &str) -> bool {
    !login.is_empty()
        && login.len() <= MAX_LOGIN_LEN
        && login
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

// One connection and how to walk it: the query that returns it, where it sits in the answer, and
// the phase its pages count towards. `phase` is None for a connection nested inside another
// read's nodes, because a card counts a Project's items, not one item's labels.
struct ConnectionRead {
    query: &'static str,
    path: &'static [&'static str],
    phase: Option<&'static str>,
    // The node's identity for the repeat check.
    identity: fn(&Value) -> Identity<'_>,
    expected_repository: Option<RepositoryConnectionIdentity>,
}

struct RepositoryConnectionIdentity {
    id: String,
    name_with_owner: String,
}

fn validate_repository_connection_response(
    data: &Value,
    expected: &RepositoryConnectionIdentity,
) -> Result<(), GithubFailure> {
    let node = data["node"].as_object().ok_or(GithubFailure::BadPage)?;
    let id = node
        .get("id")
        .and_then(Value::as_str)
        .ok_or(GithubFailure::BadPage)?;
    let name = node
        .get("nameWithOwner")
        .and_then(Value::as_str)
        .ok_or(GithubFailure::BadPage)?;
    if id != expected.id || name != expected.name_with_owner {
        return Err(GithubFailure::InconsistentInventory);
    }
    Ok(())
}

enum Identity<'a> {
    // Checked against every node before it.
    Known(&'a str),
    // A field-value union member added after the query was written: it arrives as
    // `{"__typename": X}` alone and is counted, since refusing it would make every board using a
    // future field kind unloadable.
    Unasked,
    // A node the schema gives an identity arrived without it: the answer is malformed.
    Missing,
}

fn node_id(node: &Value) -> Identity<'_> {
    str_field(node, "id").map_or(Identity::Missing, Identity::Known)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryChoice {
    installation_id: u64,
    id: String,
    name_with_owner: String,
    is_private: bool,
    is_archived: bool,
    has_issues: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GithubRepositoryRef {
    installation_id: u64,
    repository_id: String,
}

// Each reference names a JavaScript-safe installation and a node id, and no repository twice.
fn repository_refs_valid(repositories: &[GithubRepositoryRef]) -> bool {
    let mut ids = std::collections::HashSet::new();
    repositories.iter().all(|repository| {
        repository.installation_id != 0
            && repository.installation_id <= JS_SAFE_INTEGER
            && repository_node_id(&json!(repository.repository_id)).is_some()
            && ids.insert(repository.repository_id.as_str())
    })
}

// GitHub DateTime is UTC. Check calendar validity as well as the shared canonical shape so an
// impossible date cannot become an unavailable/NaN figure after crossing the native boundary.
fn repository_instant(value: &Value) -> Option<&str> {
    let at = github_instant(value)?;
    let year: u32 = at[..4].parse().ok()?;
    let month: u32 = at[5..7].parse().ok()?;
    let day: u32 = at[8..10].parse().ok()?;
    let hours: u32 = at[11..13].parse().ok()?;
    let minutes: u32 = at[14..16].parse().ok()?;
    let seconds: u32 = at[17..19].parse().ok()?;
    let days = match month {
        2 if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) => {
            29
        }
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return None,
    };
    ((1..=days).contains(&day) && hours < 24 && minutes < 60 && seconds < 60).then_some(at)
}

const JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn repository_node_id(value: &Value) -> Option<&str> {
    value.as_str().filter(|id| {
        !id.is_empty()
            && id.len() <= 256
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'+' | b'/' | b'='))
    })
}

fn safe_positive(value: &Value) -> Option<u64> {
    value.as_u64().filter(|n| *n > 0 && *n <= JS_SAFE_INTEGER)
}

// What the at-rest cache did for one read: how many verdicts it supplied, why the saved ones could
// not be used, and whether a save failed.
#[derive(Default)]
struct CiCacheNote {
    cached: u32,
    load: Option<SavedIssue>,
    unwritable: bool,
}

fn fatal_repository_error(failure: GithubFailure) -> bool {
    matches!(
        failure,
        GithubFailure::AuthRevoked
            | GithubFailure::AuthLapsed
            | GithubFailure::Cancelled
            | GithubFailure::Superseded
    )
}

// Which reads a context speaks for. A load holds the shared pull slot, so a cancel or a newer pull
// stops it; an estimate holds none, so it stops nothing it was not asked to and only a credential
// that changed or lapsed stops it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum PullSlot {
    Load,
    Estimate,
}

// Everything one load needs: where to send its reads, the credential to spend and the login it was
// issued to, the two stamps its guard compares against — the pull generation it started under and
// the auth epoch that credential was current under — and when the read began, on the local clock,
// which the Status fence compares against GitHub's own timestamps. It also counts what it sent:
// every request, those of the CI walk apart with the time that walk took and the rate limits it
// waited out, so a read's log line states what it sent.
struct PullCtx<'a> {
    client: &'a reqwest::Client,
    api_base: &'a str,
    state: &'a GithubSession,
    on_progress: &'a (dyn Fn(GithubProjectProgress) + Sync),
    token: String,
    login: String,
    epoch: u64,
    slot: PullSlot,
    generation: u64,
    started_at: String,
    started: Instant,
    requests: AtomicU64,
    ci_requests: AtomicU64,
    ci_ms: AtomicU64,
    limit_waits: AtomicU64,
    limit_wait_ms: AtomicU64,
    repository_budget: Option<Mutex<RepositoryBudget>>,
    project_recovery: Option<Mutex<ProjectRecoveryBudget>>,
}

impl PullCtx<'_> {
    // Checked between every pair of awaits and once more before the result is returned. A cancel
    // or a newer pull (for a load), a disconnect, or a credential that was replaced or renewed away
    // underneath means this read speaks for something nobody is waiting for, and a stale dashboard
    // is worse than none. The held session's own deadline is read, so a lapse mid-read ends the
    // read and keeps the sign-in for the next read to renew.
    fn guard(&self) -> Result<(), GithubFailure> {
        if self.slot == PullSlot::Load {
            if self.state.pull_cancel.load(Ordering::SeqCst) {
                return Err(GithubFailure::Cancelled);
            }
            if self.state.pull_generation.load(Ordering::SeqCst) != self.generation {
                return Err(GithubFailure::Superseded);
            }
        }
        let cell = lock_field(&self.state.cell);
        let held = cell.current.as_ref().filter(|s| s.token == self.token);
        let Some(session) = held.filter(|_| cell.epoch == self.epoch) else {
            return Err(GithubFailure::Superseded);
        };
        if remaining_secs(session.expires_at) == 0 {
            return Err(GithubFailure::AuthLapsed);
        }
        Ok(())
    }

    // One line per read, after it settled: how long it took and how many requests it sent, the CI
    // walk's apart. Fixed labels and counts only; a failure's text is never printed.
    fn log_read(&self, op: &str, failure: Option<&GithubFailure>) {
        let outcome = match failure {
            None => "ok",
            Some(GithubFailure::Cancelled) => "cancelled",
            Some(GithubFailure::Superseded) => "superseded",
            Some(_) => "failed",
        };
        log::info!(
            "{}",
            event_line(
                "github read",
                &format!(
                    "op={op} outcome={outcome} elapsed_ms={} requests={} ci_requests={} ci_ms={} limit_waits={} limit_wait_ms={}",
                    self.started.elapsed().as_millis(),
                    self.requests.load(Ordering::SeqCst),
                    self.ci_requests.load(Ordering::SeqCst),
                    self.ci_ms.load(Ordering::SeqCst),
                    self.limit_waits.load(Ordering::SeqCst),
                    self.limit_wait_ms.load(Ordering::SeqCst),
                )
            )
        );
    }

    fn report(&self, phase: &'static str, loaded: u64, total: u64) {
        (self.on_progress)(GithubProjectProgress {
            phase,
            loaded,
            total,
        });
    }
}

async fn begin_pull<'a>(
    client: &'a reqwest::Client,
    api_base: &'a str,
    state: &'a GithubSession,
    on_progress: &'a (dyn Fn(GithubProjectProgress) + Sync),
) -> Result<PullCtx<'a>, GithubFailure> {
    begin_read(client, api_base, state, on_progress, PullSlot::Load).await
}

// A context that leaves the pull slot as it is: a load already running stays current.
async fn begin_estimate<'a>(
    client: &'a reqwest::Client,
    api_base: &'a str,
    state: &'a GithubSession,
) -> Result<PullCtx<'a>, GithubFailure> {
    begin_read(client, api_base, state, &|_| {}, PullSlot::Estimate).await
}

// A read renews a token near its end before it takes the credential it will spend. The credential
// is taken before any generation is stamped, so a refusal stamps none.
async fn begin_read<'a>(
    client: &'a reqwest::Client,
    api_base: &'a str,
    state: &'a GithubSession,
    on_progress: &'a (dyn Fn(GithubProjectProgress) + Sync),
    slot: PullSlot,
) -> Result<PullCtx<'a>, GithubFailure> {
    renew_if_due(client, state).await?;
    let (token, login, epoch) = take_credential(state)?;
    let generation = match slot {
        PullSlot::Load => start_project_pull(state),
        PullSlot::Estimate => state.pull_generation.load(Ordering::SeqCst),
    };
    Ok(PullCtx {
        client,
        api_base,
        state,
        on_progress,
        token,
        login,
        epoch,
        slot,
        generation,
        started_at: github_now(),
        started: Instant::now(),
        requests: AtomicU64::new(0),
        ci_requests: AtomicU64::new(0),
        ci_ms: AtomicU64::new(0),
        limit_waits: AtomicU64::new(0),
        limit_wait_ms: AtomicU64::new(0),
        repository_budget: None,
        project_recovery: None,
    })
}

// GitHub's DateTime scalar as the API renders it: `YYYY-MM-DDTHH:MM:SSZ`, UTC, whole seconds. One
// fixed shape is what lets two instants be compared as strings; anything else is refused.
fn github_instant(value: &Value) -> Option<&str> {
    let s = value.as_str()?;
    let shaped = s.len() == 20
        && s.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b'T',
            13 | 16 => b == b':',
            19 => b == b'Z',
            _ => b.is_ascii_digit(),
        });
    shaped.then_some(s)
}

// Now, on the local clock, in the shape `github_instant` accepts.
fn github_now() -> String {
    github_instant_at(now_ms())
}

fn github_instant_at(epoch_ms: i64) -> String {
    format!("{}Z", &iso_utc_from_epoch_ms(epoch_ms)[..19])
}

// A commit id as a REST path takes it: forty lowercase hex digits.
#[derive(Clone, Copy)]
struct Sha<'a>(&'a str);

impl<'a> Sha<'a> {
    fn new(sha: &'a str) -> Option<Self> {
        (sha.len() == 40 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
            .then_some(Sha(sha))
    }
}

struct CiWindow {
    from: String,
    read_at: String,
}

impl CiWindow {
    fn at_read() -> Self {
        #[cfg(test)]
        let epoch_ms = test_support::CI_READ_MS;
        #[cfg(not(test))]
        let epoch_ms = now_ms();
        Self {
            from: github_instant_at(epoch_ms - 30 * 86_400_000),
            read_at: github_instant_at(epoch_ms),
        }
    }

    fn contains(&self, merged_at: &str) -> bool {
        self.from.as_str() <= merged_at && merged_at <= self.read_at.as_str()
    }
}

// Reverts still need every merge. Only eligible, routed subjects reach the cache or a retry.
fn closing_ci_subjects(
    merged: &[&ClosingPrReview],
    pulls: &std::collections::HashMap<String, MergedPull>,
    window: &CiWindow,
    permissions: &CiPermissions,
) -> (
    Vec<CiSubject>,
    std::collections::HashMap<String, CiEvidence>,
) {
    let mut evidence = std::collections::HashMap::new();
    let subjects = merged
        .iter()
        .filter_map(|pr| {
            let merged_at = pr.merged_at.as_deref()?;
            if !window.contains(merged_at) {
                evidence.insert(
                    pr.id.clone(),
                    CiEvidence::OutsideWindow {
                        read_at: window.read_at.clone(),
                    },
                );
                return None;
            }
            ci_route(permissions, &pr.repository)?;
            let head = pulls.get(&pr.id)?.head.clone();
            evidence.insert(pr.id.clone(), CiEvidence::NotRead);
            Some(CiSubject {
                id: pr.id.clone(),
                number: pr.number,
                repository: pr.repository.clone(),
                merged_at: merged_at.to_string(),
                head,
            })
        })
        .collect();
    (subjects, evidence)
}

// A read or retry is current while its credential stands, no newer pull stamped a generation and
// no cancel is set; checked under the `cell` lock a disconnect holds.
fn pull_is_current(cell: &SessionCell, state: &GithubSession, epoch: u64, generation: u64) -> bool {
    cell.epoch == epoch
        && state.pull_generation.load(Ordering::SeqCst) == generation
        && !state.pull_cancel.load(Ordering::SeqCst)
}

// The earliest instant the budget comes back among these verdicts, or None when none ran out.
// Every reset has `github_instant`'s fixed shape, so the earliest also sorts first.
fn earliest_budget_reset<'a>(evidence: impl Iterator<Item = &'a CiEvidence>) -> Option<String> {
    evidence
        .filter_map(|ci| match ci {
            CiEvidence::BudgetExhausted { reset } => Some(reset),
            _ => None,
        })
        .min()
        .cloned()
}

// GitHub refusing the read as revoked is the credential's death certificate, so the session stops
// holding it. The epoch captured before the pull fences that drop: a pull walks every item, so a
// disconnect and a reconnect can land while GitHub is answering, and a refusal that arrives then
// spoke for a credential nobody holds any more. A renewal keeps the epoch, so the token the read
// spent fences it too: a refusal of a token renewed away is superseded and leaves the renewed one
// alone, and so is a refusal of the token a renewal is replacing, from its refresh request
// until the renewed pair is swapped in. The fence and the drop happen under one hold of the lock,
// so no reconnect can slip between them; the outcome otherwise travels untouched, because
// `PullCtx::guard` is what refuses a stale dashboard.
fn settle_project_fetch<T>(
    state: &GithubSession,
    epoch: u64,
    token: &str,
    outcome: Result<T, GithubFailure>,
) -> Result<T, GithubFailure> {
    let revoked = matches!(outcome, Err(GithubFailure::AuthRevoked));
    let mut g = lock_field(&state.cell);
    if revoked && g.epoch == epoch {
        if g.renewed_away.as_deref() == Some(token)
            || !g.current.as_ref().is_some_and(|s| s.token == token)
        {
            return Err(GithubFailure::Superseded);
        }
        drop_current(&mut g);
    }
    outcome
}

#[cfg(all(test, feature = "live-github-probe"))]
mod live_probe;
#[cfg(test)]
mod test_support;
#[cfg(test)]
mod tests;
