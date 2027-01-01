// The checks (CI) verdict read: one merged pull request's CI evidence, read over REST from its
// head after the Project's items, with the verdicts saved at rest, the retry of what a spent
// budget left unread, and the installations' permission list those reads route by.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use futures_util::stream::{self, StreamExt};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;

use crate::time::now_ms;

use super::{
    begin_pull, budget_reset, cache, ci, earliest_budget_reset, fatal_repository_error,
    github_instant, has_next_page, is_rest_rate_limit, lacking, lock_field, parse_numeric_header,
    pull_is_current, rate_limit_kind, rate_limit_wait, read_installations, rest_send,
    settle_project_fetch, str_field, unique_header_value, CiCacheNote, GithubFailure,
    GithubProjectProgress, GithubSession, PullCtx, RepoPath, RestPath, SavedIssue, Sha,
    RATE_LIMIT_RETRIES, REST_RESERVE, UNREADABLE_MARK,
};

// What the installations read says about the reads CI evidence needs: the accounts whose
// installation of this app withholds each one, each list sorted, or why the list could not be
// read. Untagged, so the page receives `{ checksMissing, actionsMissing, statusesMissing }` or
// `{ unreadable }`.
#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum CiPermissions {
    #[serde(rename_all = "camelCase")]
    Read {
        checks_missing: Vec<String>,
        actions_missing: Vec<String>,
        statuses_missing: Vec<String>,
    },
    Unreadable {
        unreadable: String,
    },
}

// One merged pull request's CI evidence. `Counted` is its failed heads before the first witnessed
// green head and whether one exists; `NoChecks` says no check run or commit status concluded while
// it was ready for review. The rest say why there is no count: a head still running, or one holding
// a check run that a run re-run after the merge cannot place (`unplaceable`), a force push
// with no Actions read to see the replaced heads, a force push with no Actions run at all while
// another reporter shows on the merged head, a list longer than the read covers, an answer GitHub
// refused or that did not add up, or the hour's REST budget spent until `reset`. `NotRead` is owed
// a result. `OutsideWindow` records the load's cutoff so a Snapshot keeps the same exclusions.
#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum CiEvidence {
    Counted {
        failed_heads: u32,
        green: bool,
    },
    NoChecks,
    Incomplete {
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        unplaceable: bool,
    },
    ForcePushedNoActions,
    ForcePushedOtherReporter,
    Capped,
    Unreadable,
    BudgetExhausted {
        reset: String,
    },
    NotRead,
    OutsideWindow {
        read_at: String,
    },
}

impl From<ci::CiVerdict> for CiEvidence {
    fn from(verdict: ci::CiVerdict) -> Self {
        match verdict {
            ci::CiVerdict::Counted {
                failed_heads,
                green,
            } => CiEvidence::Counted {
                failed_heads,
                green,
            },
            ci::CiVerdict::Incomplete { unplaceable } => CiEvidence::Incomplete { unplaceable },
            ci::CiVerdict::NoChecks => CiEvidence::NoChecks,
            ci::CiVerdict::Unreadable => CiEvidence::Unreadable,
            ci::CiVerdict::Capped => CiEvidence::Capped,
        }
    }
}

impl CiEvidence {
    // The kind as the page receives it, for the log line's counts.
    pub(super) fn kind(&self) -> &'static str {
        match self {
            CiEvidence::Counted { .. } => "counted",
            CiEvidence::NoChecks => "nochecks",
            CiEvidence::Incomplete { .. } => "incomplete",
            CiEvidence::ForcePushedNoActions => "forcepushednoactions",
            CiEvidence::ForcePushedOtherReporter => "forcepushedotherreporter",
            CiEvidence::Capped => "capped",
            CiEvidence::Unreadable => "unreadable",
            CiEvidence::BudgetExhausted { .. } => "budgetexhausted",
            CiEvidence::NotRead => "notread",
            CiEvidence::OutsideWindow { .. } => "outsidewindow",
        }
    }
}

// Which accounts withhold Checks, Actions or Commit statuses read. A list that could not be read
// is Unreadable with its kind, never one in which every grant is held, and costs the CI evidence
// alone.
pub(super) async fn read_ci_permissions(ctx: &PullCtx<'_>) -> Result<CiPermissions, GithubFailure> {
    let installations = match read_installations(ctx).await? {
        Ok(installations) => installations,
        Err(unreadable) => return Ok(CiPermissions::Unreadable { unreadable }),
    };
    Ok(CiPermissions::Read {
        checks_missing: lacking(&installations, |grants| &grants.checks),
        actions_missing: lacking(&installations, |grants| &grants.actions),
        statuses_missing: lacking(&installations, |grants| &grants.statuses),
    })
}

// A merged pull request's head as the CI evidence needs it: its merged commit, its branch in its
// head repository (None once that repository is gone), when it opened, its draft events, and
// whether its branch was ever force-pushed.
pub(super) struct PullHead {
    head_ref_oid: String,
    head_ref_name: String,
    head_repository: Option<String>,
    created_at: String,
    draft_events: Vec<ci::DraftEvent>,
    force_pushed: bool,
}

// A merged closing pull request as its CI evidence reads take it: everything they need without
// the GraphQL batch, so a retry can read it again from the pending set alone.
#[derive(Clone)]
pub(super) struct CiSubject {
    pub(super) id: String,
    pub(super) number: u64,
    pub(super) repository: String,
    pub(super) merged_at: String,
    pub(super) head: Result<Arc<PullHead>, CiEvidence>,
}

// The ready-for-review and convert-to-draft events a `draftEvents` page carries, or None when any
// of them cannot be read.
pub(super) fn parse_draft_event_nodes(draft: &Value) -> Option<Vec<ci::DraftEvent>> {
    draft
        .get("nodes")
        .and_then(Value::as_array)?
        .iter()
        .map(|event| {
            let at = github_instant(&event["createdAt"])?.to_string();
            match str_field(event, "__typename")? {
                "ReadyForReviewEvent" => Some(ci::DraftEvent::Ready(at)),
                "ConvertToDraftEvent" => Some(ci::DraftEvent::Draft(at)),
                _ => None,
            }
        })
        .collect()
}

// A head the batch cannot describe costs that pull request's CI evidence alone: Unreadable, or
// Capped when it has more draft events than the twenty read.
pub(super) fn parse_pull_head(node: &Value) -> Result<PullHead, CiEvidence> {
    let unreadable = || CiEvidence::Unreadable;
    // Null is a deleted head repository; one GitHub refused carries `mark_tolerated`'s mark.
    let head_repository = match node.get("headRepository").ok_or_else(unreadable)? {
        Value::Null => None,
        Value::String(mark) if mark == UNREADABLE_MARK => return Err(unreadable()),
        repository => Some(
            str_field(repository, "nameWithOwner")
                .ok_or_else(unreadable)?
                .to_string(),
        ),
    };
    let draft = &node["draftEvents"];
    let draft_events = parse_draft_event_nodes(draft).ok_or_else(unreadable)?;
    let head = PullHead {
        head_ref_oid: str_field(node, "headRefOid")
            .ok_or_else(unreadable)?
            .to_string(),
        head_ref_name: str_field(node, "headRefName")
            .ok_or_else(unreadable)?
            .to_string(),
        head_repository,
        created_at: github_instant(&node["createdAt"])
            .ok_or_else(unreadable)?
            .to_string(),
        draft_events,
        force_pushed: node["forcePushes"]
            .get("totalCount")
            .and_then(Value::as_u64)
            .ok_or_else(unreadable)?
            > 0,
    };
    match draft["pageInfo"]
        .get("hasNextPage")
        .and_then(Value::as_bool)
    {
        Some(false) => Ok(head),
        Some(true) => Err(CiEvidence::Capped),
        None => Err(unreadable()),
    }
}

// Most pages each CI evidence list is read to: a list longer leaves the pull request Capped. The
// commit list GitHub serves stops at 250, so a list that long may be cut short and is Capped too.
const RUNS_PAGES: u32 = 5;
pub(super) const COMMITS_PAGES: u32 = 3;
const CHECK_RUNS_PAGES: u32 = 3;
const STATUSES_PAGES: u32 = 3;
const PULL_COMMITS_LIMIT: usize = 250;

// Why one pull request's CI evidence stops before a verdict of its own: evidence of another kind,
// or a load that must fail whole.
pub(super) enum CiStop {
    Evidence(CiEvidence),
    Load(GithubFailure),
}

impl From<CiEvidence> for CiStop {
    fn from(evidence: CiEvidence) -> Self {
        CiStop::Evidence(evidence)
    }
}

impl From<ci::CiVerdict> for CiStop {
    fn from(verdict: ci::CiVerdict) -> Self {
        CiStop::Evidence(verdict.into())
    }
}

// Waits `duration` out for a rate-limited CI read, or fails with the reason the load ends.
pub(super) type LimitWait<'w> =
    dyn Fn(Duration) -> BoxFuture<'w, Result<(), GithubFailure>> + Sync + 'w;

// How a CI read waits a rate limit out, and the clock it measures its own queueing with.
#[derive(Clone, Copy)]
pub(super) struct LimitClock<'g, 'w> {
    wait: &'g LimitWait<'w>,
    now: &'g (dyn Fn() -> Instant + Sync),
}

impl<'g, 'w> LimitClock<'g, 'w> {
    pub(super) fn real(wait: &'g LimitWait<'w>) -> Self {
        LimitClock {
            wait,
            now: &Instant::now,
        }
    }
}

// How many pull requests a repository CI read reads at once. GitHub asks for serial requests, so
// two at once is safe only because a limit is waited out with neither lane sending meanwhile.
pub(super) const CI_LANES: usize = 2;

// What a CI read does when GitHub rate-limits one of its requests: `Settle` stops at once, as the
// Project reads do, and reads one pull request at a time; `WaitOut` reads `lanes` pull requests
// at once, waits what is left of the time GitHub names while holding `gate`, so no lane sends
// meanwhile, and sends the request again.
#[derive(Clone, Copy)]
pub(super) enum OnRateLimit<'g, 'w> {
    Settle,
    WaitOut {
        clock: LimitClock<'g, 'w>,
        gate: &'g tokio::sync::RwLock<()>,
        lanes: usize,
    },
}

// The CI evidence reads' one route to rest_send. Project reads stop after a rate limit or an
// answer below REST_RESERVE, with the reset instant. Aggregates use their latched typed stop,
// after a rate limit has been waited out `RATE_LIMIT_RETRIES` times where `on_limit` says to.
// `exhausted` is the walk's, so a Project limit carries to every later subject.
// A dead credential or stopped load fails the read; other refusals, network failures and malformed
// answers cost one pull request's evidence as Unreadable. A network failure also sets
// `network_failed`, which the engineering change read reports as unreachable and a Project's CI
// read rejects as `network-error` once its walk ends.
pub(super) struct CiReader<'a, 'b> {
    pub(super) ctx: &'a PullCtx<'b>,
    pub(super) exhausted: &'a Mutex<Option<String>>,
    pub(super) repository_stopped: bool,
    pub(super) network_failed: bool,
    pub(super) on_limit: OnRateLimit<'a, 'b>,
}

impl CiReader<'_, '_> {
    async fn get(
        &mut self,
        path: &RestPath,
    ) -> Result<(reqwest::header::HeaderMap, Value), CiStop> {
        let mut earlier_limits = 0;
        let sent = loop {
            self.ctx.guard().map_err(CiStop::Load)?;
            if let Some(stop) = self.ctx.repository_stop() {
                self.repository_stopped = true;
                return Err(stop.ci_evidence().into());
            }
            if let Some(reset) = lock_field(self.exhausted).clone() {
                return Err(CiEvidence::BudgetExhausted { reset }.into());
            }
            if let OnRateLimit::WaitOut { gate, .. } = self.on_limit {
                drop(gate.read().await);
            }
            let sent = rest_send(self.ctx, path).await;
            let (OnRateLimit::WaitOut { clock, gate, .. }, Ok((status, headers, body))) =
                (self.on_limit, &sent)
            else {
                break sent;
            };
            if earlier_limits == RATE_LIMIT_RETRIES || !is_rest_rate_limit(*status, headers, body) {
                break sent;
            }
            let answered = (clock.now)();
            let pause = rate_limit_wait(
                headers,
                u64::try_from(now_ms()).unwrap_or(0),
                earlier_limits,
            );
            let (_held, left) = match gate.try_write() {
                Ok(held) => (held, pause),
                // Time spent queued behind the other lane's wait counts against the wait GitHub
                // named.
                Err(_) => (
                    gate.write().await,
                    pause.saturating_sub((clock.now)().saturating_duration_since(answered)),
                ),
            };
            let mut waited = (clock.wait)(left);
            // The read's guard is polled every 100 ms meanwhile, so a stop or a newer load ends a
            // wait of any length.
            loop {
                tokio::select! {
                    done = &mut waited => {
                        done.map_err(CiStop::Load)?;
                        break;
                    }
                    () = tokio::time::sleep(Duration::from_millis(100)) => {
                        self.ctx.guard().map_err(CiStop::Load)?;
                    }
                }
            }
            self.ctx.limit_waits.fetch_add(1, Ordering::SeqCst);
            let left_ms = u64::try_from(left.as_millis()).unwrap_or(u64::MAX);
            // The update always applies: the closure never declines.
            let _ = self
                .ctx
                .limit_wait_ms
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |ms| {
                    Some(ms.saturating_add(left_ms))
                });
            earlier_limits += 1;
        };
        let answer = sent.and_then(|(status, headers, body)| {
            self.ctx
                .refresh_repository_budget(false, status, &headers, &body)?;
            Ok((status, headers, body))
        });
        let (status, headers, body) = match answer {
            Ok(answer) => answer,
            Err(failure)
                if !fatal_repository_error(failure) && self.ctx.repository_stop().is_some() =>
            {
                self.repository_stopped = true;
                return Err(self
                    .ctx
                    .repository_stop()
                    .expect("latched stop")
                    .ci_evidence()
                    .into());
            }
            Err(GithubFailure::NetworkError) => {
                self.network_failed = true;
                return Err(CiEvidence::Unreadable.into());
            }
            Err(failure) => return Err(CiStop::Load(failure)),
        };
        if rate_limit_kind(status, &headers).is_some() {
            let reset = budget_reset(&headers);
            *lock_field(self.exhausted) = Some(reset.clone());
            return Err(CiEvidence::BudgetExhausted { reset }.into());
        }
        match status {
            200 => {}
            401 => return Err(CiStop::Load(GithubFailure::AuthRevoked)),
            _ => return Err(CiEvidence::Unreadable.into()),
        }
        if self.ctx.repository_budget.is_none()
            && unique_header_value(&headers, "x-ratelimit-remaining", parse_numeric_header)
                .is_some_and(|remaining| remaining < REST_RESERVE)
        {
            *lock_field(self.exhausted) = Some(budget_reset(&headers));
        }
        Ok((headers, body))
    }

    // One page of a list, from the answer's `key` field or the answer itself, and whether GitHub
    // has a further page.
    pub(super) async fn page<T: DeserializeOwned>(
        &mut self,
        path: &RestPath,
        key: Option<&str>,
    ) -> Result<(Vec<T>, bool), CiStop> {
        let (headers, mut body) = self.get(path).await?;
        let list = match key {
            Some(key) => body.get_mut(key).map(Value::take).unwrap_or(Value::Null),
            None => body,
        };
        let list = serde_json::from_value(list).map_err(|_| CiEvidence::Unreadable)?;
        Ok((list, has_next_page(&headers)))
    }

    // Every page of a list, up to `cap` pages: a further page past them leaves it Capped.
    async fn pages<T: DeserializeOwned>(
        &mut self,
        path: impl Fn(u32) -> RestPath,
        key: Option<&str>,
        cap: u32,
    ) -> Result<Vec<T>, CiStop> {
        let mut list = Vec::new();
        for page in 1..=cap {
            let (items, more) = self.page(&path(page), key).await?;
            list.extend(items);
            if !more {
                return Ok(list);
            }
        }
        Err(CiEvidence::Capped.into())
    }
}

// Which route reads an account's CI evidence: none without the Checks or the Commit statuses
// read (or when the installations could not be read), the fallback without the Actions read. GitHub logins are
// case-insensitive, so the account matches the repository's owner in any case.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CiRoute {
    Actions,
    Fallback,
}

pub(super) fn ci_route(permissions: &CiPermissions, repository: &str) -> Option<CiRoute> {
    let CiPermissions::Read {
        checks_missing,
        actions_missing,
        statuses_missing,
    } = permissions
    else {
        return None;
    };
    let owner = repository
        .split_once('/')
        .map_or(repository, |(owner, _)| owner);
    let missing = |accounts: &[String]| accounts.iter().any(|a| a.eq_ignore_ascii_case(owner));
    if missing(checks_missing) || missing(statuses_missing) {
        None
    } else if missing(actions_missing) {
        Some(CiRoute::Fallback)
    } else {
        Some(CiRoute::Actions)
    }
}

// Each subject's CI evidence, by id, for those whose account grants the Checks and the Commit
// statuses read, and how many came from the saved verdicts without a request. Each final verdict
// is saved as it is handed on, so a read that stops partway keeps what it read. Once the REST
// budget is spent every later subject still owed a read is BudgetExhausted without a request.
// An aggregate stop uses its validated reset, or Capped/Unreadable without an invented instant.
// A settled subject keeps its verdict; only a dead credential or a stopped load fails the read.
// Each verdict is also handed to `on_settled` as it is handed on. `WaitOut` reads its `lanes`
// subjects at once, each one's requests in order, and hands verdicts on in subject order.
async fn read_ci<'w>(
    ctx: &PullCtx<'w>,
    subjects: &[CiSubject],
    permissions: &CiPermissions,
    store: Option<&mut CiStore<'_>>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
    on_limit: OnRateLimit<'_, 'w>,
) -> Result<CiWalk, GithubFailure> {
    // A load awaits its reads one at a time, so the requests between these two readings are the
    // walk's own.
    let (before, started) = (ctx.requests.load(Ordering::SeqCst), Instant::now());
    let walked = read_ci_walk(ctx, subjects, permissions, store, on_settled, on_limit).await;
    ctx.ci_requests.fetch_add(
        ctx.requests.load(Ordering::SeqCst) - before,
        Ordering::SeqCst,
    );
    ctx.ci_ms
        .fetch_add(started.elapsed().as_millis() as u64, Ordering::SeqCst);
    walked
}

// What a walk settled: the evidence by id, how many came from saved verdicts, and whether a request
// met a network failure.
struct CiWalk {
    evidence: std::collections::HashMap<String, CiEvidence>,
    cached: u32,
    network_failed: bool,
}

// The verdicts saved under one sign-in and permission list: the cache as the load found it, where
// verdicts are saved (none: nowhere), and whether a save failed.
struct CiStore<'a> {
    fingerprint: cache::Fingerprint,
    loaded: Option<cache::CiCache>,
    path: Option<&'a Path>,
    unwritable: bool,
}

fn reused_ci(store: Option<&CiStore<'_>>, pr: &CiSubject) -> Option<CiEvidence> {
    let store = store?;
    cache::reusable_ci(
        store.loaded.as_ref()?,
        &store.fingerprint,
        &pr.id,
        &pr.merged_at,
    )
}

// Saves a verdict the moment it is read, if it is final. A verdict with an unfinished head is
// shown but never saved. The write is the fenced one, so a read that has stopped saves nothing.
fn save_settled_ci(
    ctx: &PullCtx<'_>,
    store: &mut CiStore<'_>,
    pr: &CiSubject,
    ci: &CiEvidence,
    unfinished: bool,
) {
    let Some(path) = store.path.filter(|_| !unfinished) else {
        return;
    };
    let mut settled = cache::CiCache::new(store.fingerprint.clone());
    let read_ms = u64::try_from(now_ms()).unwrap_or(0);
    if settled.settle(&pr.id, &pr.merged_at, ci, read_ms)
        && store_ci_cache_if_current(ctx.state, ctx.epoch, ctx.generation, path, settled).is_err()
    {
        store.unwritable = true;
    }
}

// What one subject's lane settled, before it is handed on in subject order: nothing without a
// route, a saved verdict, or a read one with whether a head was unfinished, whether the
// repository stop ended that lane's read and whether a request met a network failure.
enum LaneCi {
    NoRoute,
    Saved(CiEvidence),
    Read {
        ci: CiEvidence,
        unfinished: bool,
        repository_stopped: bool,
        network_failed: bool,
    },
}

async fn read_ci_walk<'w>(
    ctx: &PullCtx<'w>,
    subjects: &[CiSubject],
    permissions: &CiPermissions,
    mut store: Option<&mut CiStore<'_>>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
    on_limit: OnRateLimit<'_, 'w>,
) -> Result<CiWalk, GithubFailure> {
    let lanes = match on_limit {
        OnRateLimit::Settle => 1,
        OnRateLimit::WaitOut { lanes, .. } => lanes,
    };
    // The loaded cache is fixed for the walk, so every reuse is known before any lane starts.
    let saved: Vec<Option<CiEvidence>> = subjects
        .iter()
        .map(|pr| reused_ci(store.as_deref(), pr))
        .collect();
    let exhausted = &Mutex::new(None);
    let reads: Vec<_> = subjects
        .iter()
        .zip(saved)
        .enumerate()
        .map(|(index, (pr, saved))| {
            read_ci_lane(ctx, permissions, exhausted, on_limit, index, pr, saved)
        })
        .collect();
    let mut settling = stream::iter(reads).buffer_unordered(lanes);
    // A load-failing refusal in any lane returns at once, dropping the other lane's request or
    // wait; every other verdict waits here until those before it are handed on.
    let mut held = std::collections::BTreeMap::new();
    let mut next = 0;
    let mut evidence = std::collections::HashMap::new();
    let mut cached = 0;
    let mut network_failed = false;
    while let Some(settled) = settling.next().await {
        let (index, lane) = settled?;
        held.insert(index, lane);
        while let Some(lane) = held.remove(&next) {
            let pr = &subjects[next];
            let ci = match lane {
                LaneCi::NoRoute => None,
                LaneCi::Saved(ci) => {
                    cached += 1;
                    Some(ci)
                }
                LaneCi::Read {
                    ci,
                    unfinished,
                    repository_stopped,
                    network_failed: lost,
                } => {
                    network_failed |= lost;
                    if let Some(store) = store.as_deref_mut() {
                        save_settled_ci(ctx, store, pr, &ci, unfinished);
                    }
                    if repository_stopped {
                        lock_field(
                            ctx.repository_budget
                                .as_ref()
                                .expect("aggregate budget exists"),
                        )
                        .unfinished_ci
                        .insert(pr.id.clone());
                    }
                    Some(ci)
                }
            };
            if let Some(ci) = ci {
                on_settled(vec![CiUpdate {
                    id: pr.id.clone(),
                    ci: Some(ci.clone()),
                }]);
                evidence.insert(pr.id.clone(), ci);
            }
            next += 1;
            ctx.report("checks", next as u64, subjects.len() as u64);
        }
    }
    Ok(CiWalk {
        evidence,
        cached,
        network_failed,
    })
}

// One subject's lane: its route, its saved verdict, or its own read with its own repository stop.
async fn read_ci_lane<'w>(
    ctx: &PullCtx<'w>,
    permissions: &CiPermissions,
    exhausted: &Mutex<Option<String>>,
    on_limit: OnRateLimit<'_, 'w>,
    index: usize,
    pr: &CiSubject,
    saved: Option<CiEvidence>,
) -> Result<(usize, LaneCi), GithubFailure> {
    let Some(route) = ci_route(permissions, &pr.repository) else {
        return Ok((index, LaneCi::NoRoute));
    };
    if let Some(ci) = saved {
        return Ok((index, LaneCi::Saved(ci)));
    }
    let mut reader = CiReader {
        ctx,
        exhausted,
        repository_stopped: false,
        network_failed: false,
        on_limit,
    };
    let (ci, unfinished) = match pull_ci(&mut reader, route, pr).await {
        Ok(read) => (read.verdict.into(), read.unfinished_heads),
        Err(CiStop::Evidence(ci)) => (ci, false),
        Err(CiStop::Load(failure)) => return Err(failure),
    };
    let repository_stopped = reader.repository_stopped;
    let network_failed = reader.network_failed;
    Ok((
        index,
        LaneCi::Read {
            ci,
            unfinished,
            repository_stopped,
            network_failed,
        },
    ))
}

async fn pull_ci(
    reader: &mut CiReader<'_, '_>,
    route: CiRoute,
    pr: &CiSubject,
) -> Result<ci::PrRead, CiStop> {
    let head = pr.head.as_ref().map_err(Clone::clone)?;
    let merged_at = pr.merged_at.as_str();
    let intervals = ci::ready_intervals(&head.created_at, merged_at, &head.draft_events)?;
    let repo = RepoPath::new(&pr.repository).ok_or(CiEvidence::Unreadable)?;
    Ok(match route {
        CiRoute::Actions => {
            actions_verdict(reader, &repo, pr.number, head, merged_at, &intervals).await?
        }
        CiRoute::Fallback => {
            if head.force_pushed {
                return Err(CiEvidence::ForcePushedNoActions.into());
            }
            let commits = read_pull_commits::<ci::PullCommit>(reader, &repo, pr.number).await?;
            let mut all_by_sha = std::collections::HashMap::new();
            for commit in &commits {
                let sha = Sha::new(&commit.sha).ok_or(CiEvidence::Unreadable)?;
                let check_runs = reader
                    .pages(
                        |page| repo.check_runs(sha, page),
                        Some("check_runs"),
                        CHECK_RUNS_PAGES,
                    )
                    .await?;
                all_by_sha.insert(sha.0, check_runs);
            }
            // The merged head's statuses, and every other commit's once one was posted there by
            // the merge.
            let oid = head.head_ref_oid.as_str();
            let merged = Sha::new(oid).ok_or(CiEvidence::Unreadable)?;
            let merged_statuses = reader
                .pages(|page| repo.statuses(merged, page), None, STATUSES_PAGES)
                .await?;
            let posted = ci::reveals_other_reporter(&[], &merged_statuses, merged_at);
            let mut statuses_by_sha = std::collections::HashMap::from([(oid, merged_statuses)]);
            if posted {
                for commit in commits.iter().filter(|commit| commit.sha != oid) {
                    let sha = Sha::new(&commit.sha).ok_or(CiEvidence::Unreadable)?;
                    let statuses = reader
                        .pages(|page| repo.statuses(sha, page), None, STATUSES_PAGES)
                        .await?;
                    statuses_by_sha.insert(sha.0, statuses);
                }
            }
            ci::pr_read(&ci::head_verdicts_from_check_runs(
                &commits,
                &all_by_sha,
                &statuses_by_sha,
                merged_at,
                &intervals,
                oid,
            )?)
        }
    })
}

// The pull request's commits, oldest first. GitHub serves at most 250, so a list that long may be
// cut short: Capped. A list naming one commit twice would judge it twice: Unreadable.
pub(super) async fn read_pull_commits<T: DeserializeOwned + ci::CommitSha>(
    reader: &mut CiReader<'_, '_>,
    repo: &RepoPath,
    number: u64,
) -> Result<Vec<T>, CiStop> {
    let commits: Vec<T> = reader
        .pages(|page| repo.pull_commits(number, page), None, COMMITS_PAGES)
        .await?;
    if commits.len() >= PULL_COMMITS_LIMIT {
        return Err(CiEvidence::Capped.into());
    }
    let mut shas = std::collections::HashSet::new();
    if !commits.iter().all(|commit| shas.insert(commit.sha())) {
        return Err(CiEvidence::Unreadable.into());
    }
    Ok(commits)
}

// The runs the pull request's own branch made in its own repository that belong to it: every run
// made once it opened, and an earlier one only on a commit of its own (which may need its commit
// list, handed back when read). None made and one came from elsewhere on a force-pushed branch:
// the replaced heads' runs are beyond telling apart.
async fn kept_runs(
    reader: &mut CiReader<'_, '_>,
    repo: &RepoPath,
    number: u64,
    head: &PullHead,
    runs: Vec<ci::WorkflowRun>,
) -> Result<(Vec<ci::WorkflowRun>, Option<Vec<ci::PullCommit>>), CiStop> {
    let (runs, elsewhere) =
        ci::branch_runs(runs, &head.head_ref_name, head.head_repository.as_deref());
    let commits = if ci::needs_commit_list(&runs, &head.created_at) {
        Some(read_pull_commits(reader, repo, number).await?)
    } else {
        None
    };
    let kept = ci::keep_opened_runs(runs, &head.created_at, commits.as_deref().unwrap_or(&[]));
    if kept.is_empty() && elsewhere && head.force_pushed {
        return Err(CiEvidence::ForcePushedNoActions.into());
    }
    Ok((kept, commits))
}

// One list's pages per commit, as far as one pull request's reads have asked for them, so no
// address is asked twice.
struct CommitPages<T> {
    path: fn(&RepoPath, Sha, u32) -> RestPath,
    key: Option<&'static str>,
    cap: u32,
    read: std::collections::HashMap<String, ReadPages<T>>,
}

// A commit's items from every page read, how many pages that is, and whether the last one read
// was GitHub's last.
struct ReadPages<T> {
    items: Vec<T>,
    pages: u32,
    whole: bool,
}

impl<T: DeserializeOwned> CommitPages<T> {
    fn new(path: fn(&RepoPath, Sha, u32) -> RestPath, key: Option<&'static str>, cap: u32) -> Self {
        CommitPages {
            path,
            key,
            cap,
            read: std::collections::HashMap::new(),
        }
    }

    // The commit's next page: its number, its items and whether GitHub has a further one.
    async fn next_page(
        &mut self,
        reader: &mut CiReader<'_, '_>,
        repo: &RepoPath,
        sha: Sha<'_>,
    ) -> Result<(u32, &[T], bool), CiStop> {
        let read = self
            .read
            .entry(sha.0.to_string())
            .or_insert_with(|| ReadPages {
                items: Vec::new(),
                pages: 0,
                whole: false,
            });
        let page = read.pages + 1;
        let (items, more) = reader.page(&(self.path)(repo, sha, page), self.key).await?;
        let from = read.items.len();
        read.items.extend(items);
        read.pages = page;
        read.whole = !more;
        Ok((page, &read.items[from..], more))
    }

    // The commit's whole list, read on from where it stopped: a further page past the cap leaves
    // it Capped.
    async fn whole(
        &mut self,
        reader: &mut CiReader<'_, '_>,
        repo: &RepoPath,
        sha: Sha<'_>,
    ) -> Result<&[T], CiStop> {
        loop {
            match self.read.get(sha.0) {
                Some(read) if read.whole => break,
                Some(read) if read.pages == self.cap => return Err(CiEvidence::Capped.into()),
                _ => {
                    self.next_page(reader, repo, sha).await?;
                }
            }
        }
        Ok(&self.read[sha.0].items)
    }

    // What the commit's reads have brought in so far; asks for nothing more.
    fn held(&self, sha: &str) -> &[T] {
        let read = self.read.get(sha);
        read.map_or(&[][..], |read| read.items.as_slice())
    }

    fn take(&mut self, sha: &str) -> Vec<T> {
        self.read
            .remove(sha)
            .map_or_else(Vec::new, |read| read.items)
    }
}

// The Actions route: the branch's runs created by the merge, trusted only once they carry the
// merged head or the merged head's check runs show no Actions run to disagree; on disagreement
// the list is re-read once without the `created` filter. Then the merged head's check runs from
// every app and its commit statuses, and the check runs of each head whose runs may hide a failed
// attempt, up to the first witnessed green head. With no other reporter there by the merge, the
// runs decide; with one, every head in order is judged on every reporter up to the first
// witnessed green head, except a force-pushed pull request with no run, whose overwritten commits
// cannot be seen.
async fn actions_verdict(
    reader: &mut CiReader<'_, '_>,
    repo: &RepoPath,
    number: u64,
    head: &PullHead,
    merged_at: &str,
    intervals: &[(&str, &str)],
) -> Result<ci::PrRead, CiStop> {
    let oid = head.head_ref_oid.as_str();
    let branch = head.head_ref_name.as_str();
    let listed = reader
        .pages(
            |page| repo.runs(branch, Some(merged_at), page),
            Some("workflow_runs"),
            RUNS_PAGES,
        )
        .await?;
    let (mut runs, mut commits) = kept_runs(reader, repo, number, head, listed).await?;
    let mut checks = CommitPages::new(RepoPath::check_runs, Some("check_runs"), CHECK_RUNS_PAGES);
    let mut statuses = CommitPages::new(RepoPath::statuses, None, STATUSES_PAGES);
    let merged = Sha::new(oid);
    if !ci::runs_carry_merged_head(&runs, oid) {
        let merged = merged.ok_or(CiEvidence::Unreadable)?;
        loop {
            let (page, check_runs, more) = checks.next_page(reader, repo, merged).await?;
            match ci::cross_check_page(page as usize, check_runs, more, merged_at)? {
                ci::CrossCheck::NextPage => {}
                ci::CrossCheck::Clean => break,
                ci::CrossCheck::Evidence => {
                    let listed = reader
                        .pages(
                            |page| repo.runs(branch, None, page),
                            Some("workflow_runs"),
                            RUNS_PAGES,
                        )
                        .await?;
                    let listed = ci::created_by(listed, merged_at);
                    let (reread, read) = kept_runs(reader, repo, number, head, listed).await?;
                    runs = reread;
                    commits = read.or(commits);
                    if !ci::runs_carry_merged_head(&runs, oid) {
                        return Err(CiEvidence::Unreadable.into());
                    }
                    break;
                }
            }
        }
    }
    let merged = merged.ok_or(CiEvidence::Unreadable)?;
    let mut other_reporter = ci::reveals_other_reporter(
        checks.whole(reader, repo, merged).await?,
        statuses.whole(reader, repo, merged).await?,
        merged_at,
    );
    let needed = ci::heads_needing_check_runs(&runs, merged_at, intervals, oid);
    for sha in &needed {
        let commit = Sha::new(sha).ok_or(CiEvidence::Unreadable)?;
        let check_runs = checks.whole(reader, repo, commit).await?;
        other_reporter |= ci::reveals_other_reporter(check_runs, &[], merged_at);
    }
    if !other_reporter {
        let check_runs_by_head: std::collections::HashMap<&str, Vec<ci::CheckRun>> =
            needed.iter().map(|&sha| (sha, checks.take(sha))).collect();
        return Ok(ci::pr_read(&ci::head_verdicts_from_runs(
            &runs,
            &check_runs_by_head,
            merged_at,
            intervals,
            oid,
        )));
    }
    if head.force_pushed && runs.is_empty() {
        return Err(CiEvidence::ForcePushedOtherReporter.into());
    }
    let commits = match commits {
        Some(commits) => commits,
        None => read_pull_commits(reader, repo, number).await?,
    };
    let mut heads = Vec::new();
    let ordered = ci::ordered_heads(&commits, &runs);
    let mut unreached = ordered.iter();
    for sha in unreached.by_ref() {
        let commit = Sha::new(sha).ok_or(CiEvidence::Unreadable)?;
        let verdict = ci::head_verdict_on_walk(
            sha,
            &runs,
            checks.whole(reader, repo, commit).await?,
            statuses.whole(reader, repo, commit).await?,
            merged_at,
            intervals,
            oid,
        )?;
        let witnessed_green = verdict.witnessed_green;
        heads.push(verdict);
        if witnessed_green {
            break;
        }
    }
    // The heads the walk stopped before are judged on what was already read, asking for nothing
    // more, so unfinished evidence on them keeps the verdict from being saved.
    let unreached = unreached.map(|sha| {
        ci::head_verdict_on_walk(
            sha,
            &runs,
            checks.held(sha),
            statuses.held(sha),
            merged_at,
            intervals,
            oid,
        )
    });
    Ok(ci::pr_read(&heads).with_unreached(unreached))
}

// The subjects' CI evidence, reusing the verdicts saved under this sign-in and permission list
// and saving each final one as it settles. Without a permission list there is no fingerprint, and
// no verdict to reuse or save. It also says whether a request met a network failure.
pub(super) async fn read_ci_saved<'w>(
    ctx: &PullCtx<'w>,
    subjects: &[CiSubject],
    permissions: &CiPermissions,
    ci_cache: Option<&Path>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
    on_limit: OnRateLimit<'_, 'w>,
) -> Result<
    (
        std::collections::HashMap<String, CiEvidence>,
        CiCacheNote,
        bool,
    ),
    GithubFailure,
> {
    let fingerprint = cache::ci_fingerprint(&ctx.login, permissions);
    let loaded = match (&fingerprint, ci_cache) {
        (Some(_), Some(path)) => Some(cache::load_ci_cache(path)),
        _ => None,
    };
    let load = loaded.as_ref().and_then(|l| l.as_ref().err().copied());
    let mut store = fingerprint.map(|fingerprint| CiStore {
        fingerprint,
        loaded: loaded.and_then(Result::ok).flatten(),
        path: ci_cache,
        unwritable: false,
    });
    let CiWalk {
        evidence: ci,
        cached,
        network_failed,
    } = read_ci(
        ctx,
        subjects,
        permissions,
        store.as_mut(),
        on_settled,
        on_limit,
    )
    .await?;
    // The walk's last write, empty when it saved nothing: it replaces a cache this read found
    // corrupt or under another fingerprint, and it is how a read with nowhere to save is noted.
    let unwritable = store.is_some_and(|store| {
        store.unwritable
            || store.path.is_none_or(|path| {
                let settled = cache::CiCache::new(store.fingerprint);
                store_ci_cache_if_current(ctx.state, ctx.epoch, ctx.generation, path, settled)
                    .is_err()
            })
    });
    Ok((
        ci,
        CiCacheNote {
            cached,
            load,
            unwritable,
        },
        network_failed,
    ))
}

// Only a read still current under the lock a disconnect clears the cache under writes. A read
// that is not current writes nothing, which is no failure.
pub(super) fn store_ci_cache_if_current(
    state: &GithubSession,
    epoch: u64,
    generation: u64,
    path: &Path,
    settled: cache::CiCache,
) -> Result<(), SavedIssue> {
    let cell = lock_field(&state.cell);
    if !pull_is_current(&cell, state, epoch, generation) {
        return Ok(());
    }
    cache::write_ci_cache(path, settled)
}

// The subjects `ci` left BudgetExhausted, remembered in their order for github_ci_retry, or none
// when it left none. Only a read or retry still current writes, under the same lock as the cache.
pub(super) fn remember_ci_pending(
    ctx: &PullCtx<'_>,
    project_id: &str,
    subjects: &[CiSubject],
    ci: &std::collections::HashMap<String, CiEvidence>,
) {
    let owed: Vec<CiSubject> = subjects
        .iter()
        .filter(|pr| matches!(ci.get(&pr.id), Some(CiEvidence::BudgetExhausted { .. })))
        .cloned()
        .collect();
    let cell = lock_field(&ctx.state.cell);
    if pull_is_current(&cell, ctx.state, ctx.epoch, ctx.generation) {
        *lock_field(&ctx.state.ci_pending) = (!owed.is_empty()).then(|| CiPending {
            epoch: ctx.epoch,
            project_id: project_id.to_string(),
            prs: owed,
        });
    }
}

// ---- The CI retry ------------------------------------------------------------------
//
// A read that spends the hour's REST budget leaves the pull requests it could not read owed. The
// retry reads them again, and only them, once the budget is back: the page never names what to
// read, so a retry can only spend the credential on what this process already chose to read.

// What the last read or retry left owed: the auth epoch it was read under, the Project the pull
// requests belong to, and each one as its CI evidence reads take it. Memory only, and no Debug
// like the session: nothing here is written to disk or formatted into a log.
pub(super) struct CiPending {
    epoch: u64,
    project_id: String,
    pub(super) prs: Vec<CiSubject>,
}

// What a retry hands the page: the Project the owed pull requests belong to, the permission list
// read again, when the budget comes back if it ran out again, and each owed pull request's CI
// evidence by id.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubCiRetry {
    project_id: String,
    pub(super) ci_permissions: CiPermissions,
    ci_budget_reset: Option<String>,
    pub(super) updates: Vec<CiUpdate>,
    // For the log line only: never sent to the page.
    #[serde(skip)]
    pub(super) ci_cache: CiCacheNote,
}

// None, as on a read, when its account's installation now withholds the Checks or the Commit
// statuses read.
#[derive(Serialize)]
pub struct CiUpdate {
    pub(super) id: String,
    pub(super) ci: Option<CiEvidence>,
}

// The owed pull requests read again in their order, after the installations (a grant may have
// changed, and the saved verdicts' fingerprint with it), through the same routes, rules, saved
// verdicts and budget stop as a read. A retry is a pull: a cancel, a newer pull or a Disconnect
// stops it at the same guards and fences, and a refusal as revoked drops the credential as a
// read's does.
pub(super) async fn ci_retry_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    ci_cache: Option<&Path>,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<GithubCiRetry, GithubFailure> {
    // A set owed under an earlier sign-in is refused like none at all, before the pull takes the
    // floor, so a refusal stamps no generation and supersedes no read in flight.
    let owed = {
        let cell = lock_field(&state.cell);
        lock_field(&state.ci_pending)
            .as_ref()
            .filter(|pending| pending.epoch == cell.epoch)
            .map(|pending| {
                (
                    pending.epoch,
                    pending.project_id.clone(),
                    pending.prs.clone(),
                )
            })
    };
    let Some((epoch, project_id, owed)) = owed else {
        return Err(GithubFailure::NothingPending);
    };
    let ctx = begin_pull(client, api_base, state, on_progress).await?;
    // A sign-in installed between the check and the pull: its credential is not the one the set
    // was owed under.
    if ctx.epoch != epoch {
        return Err(GithubFailure::NothingPending);
    }
    let outcome = ci_retry_body(&ctx, ci_cache, project_id, &owed).await;
    settle_project_fetch(state, epoch, &ctx.token, outcome)
}

async fn ci_retry_body(
    ctx: &PullCtx<'_>,
    ci_cache: Option<&Path>,
    project_id: String,
    owed: &[CiSubject],
) -> Result<GithubCiRetry, GithubFailure> {
    let ci_permissions = read_ci_permissions(ctx).await?;
    let (mut ci, ci_cache_note, _) = read_ci_saved(
        ctx,
        owed,
        &ci_permissions,
        ci_cache,
        &|_| {},
        OnRateLimit::Settle,
    )
    .await?;
    ctx.guard()?;
    remember_ci_pending(ctx, &project_id, owed, &ci);
    let ci_budget_reset = earliest_budget_reset(ci.values());
    let updates = owed
        .iter()
        .map(|pr| CiUpdate {
            id: pr.id.clone(),
            ci: ci.remove(&pr.id),
        })
        .collect();
    Ok(GithubCiRetry {
        project_id,
        ci_permissions,
        ci_budget_reset,
        updates,
        ci_cache: ci_cache_note,
    })
}

#[cfg(test)]
mod tests;
