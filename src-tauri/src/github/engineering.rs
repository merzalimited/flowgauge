// The engineering flow read: each selected repository's pull request review evidence, then its
// change evidence (deployments and closed pull requests) from `changes`, answered in the order the
// repositories were asked for. Also the pull request lifecycle read the Usage read shares.

use std::sync::Mutex;

use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};

use crate::sync::lock_field;

use super::repository::{classify_repository_merged_response, read_installation_repositories};
use super::{
    begin_pull, changes, ci, fatal_repository_error, github_instant, github_now, lacking,
    parse_connection_page, parse_draft_event_nodes, pick, post_github_query_response,
    read_installations, read_pull_commits, read_repository_budget, repository_instant,
    repository_node_id, repository_refs_valid, safe_positive, settle_project_fetch, str_field,
    validate_repository_connection_response, with_cursor, CiEvidence, CiReader, CiStop,
    GithubFailure, GithubProjectProgress, GithubRepositoryRef, GithubSession, OnRateLimit, PullCtx,
    RepoPath, RepositoryBudget, RepositoryConnectionIdentity, RestPath, ENGINEERING_REQUEST_CAP,
    JS_SAFE_INTEGER,
};

// Each selected repository's newest pull requests, ENGINEERING_PULLS_PER_PAGE at a time for at
// most ENGINEERING_PULLS_PAGES pages, with the first thirty reviews and twenty draft events of
// each. Accounts are asked for only so the read can leave out bot and own reviews; titles and
// bodies are never asked for.
const ENGINEERING_PULLS_QUERY: &str = "query($repositoryId:ID!,$cursor:String){ \
  node(id:$repositoryId){ ... on Repository{ id nameWithOwner \
  pullRequests(first:50,after:$cursor,states:[OPEN,CLOSED,MERGED],orderBy:{field:CREATED_AT,direction:DESC}){ \
  totalCount pageInfo{ hasNextPage endCursor } nodes{ id number state isDraft createdAt mergedAt closedAt \
  author{ __typename login } \
  reviews(first:30){ pageInfo{ hasNextPage } nodes{ state submittedAt author{ __typename login } } } \
  draftEvents: timelineItems(first:20, itemTypes:[READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT]){ \
    pageInfo{ hasNextPage } nodes{ __typename ... on ReadyForReviewEvent{ createdAt } ... on ConvertToDraftEvent{ createdAt } } } } } } } }";
// `first:50` above.
pub(super) const ENGINEERING_PULLS_PER_PAGE: usize = 50;
pub(super) const ENGINEERING_PULLS_PAGES: u32 = 4;

// One selected repository's review and change evidence, answered in the order the repositories
// were asked for. `readAt` is the review read's; the change evidence carries its own.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineeringFlowRead {
    repository_id: String,
    read_at: String,
    reviews: EngineeringReviews,
    changes: changes::EngineeringChanges,
}

// The production deployments' first twenty statuses, asked for by the node ids the REST list
// gave, DEPLOYMENT_STATUSES_BATCH at a time. Who deployed, and what, are never asked for.
const DEPLOYMENT_STATUSES_QUERY: &str = "query($ids:[ID!]!){ nodes(ids:$ids){ ... on Deployment{ \
  databaseId commitOid environment statuses(first:20){ pageInfo{ hasNextPage } nodes{ state createdAt } } } } }";
pub(super) const DEPLOYMENT_STATUSES_BATCH: usize = 50;
// Pages of a hundred read of the deployments and of the closed pull requests; a further page past
// them leaves the list capped.
pub(super) const CHANGE_LIST_PAGES: u32 = 3;
// The traced pull requests whose commit lists are read, latest merge first.
pub(super) const TRACED_COMMIT_READS: usize = 100;

#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum EngineeringReviews {
    Read {
        capped: bool,
        oldest_created_at: Option<String>,
        pull_requests: Vec<EngineeringPull>,
    },
    Unavailable {
        reason: &'static str,
        reset: Option<String>,
    },
}

// What the page times a first review from and counts review rounds by. Account names are compared
// while GitHub's answer is parsed and never kept, so nothing here names a person.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineeringPull {
    id: String,
    number: u64,
    state: String,
    created_at: String,
    ready_at: Option<String>,
    first_response_at: Option<String>,
    returned_to_draft: bool,
    merged_at: Option<String>,
    closed_at: Option<String>,
    evidence: &'static str,
    review_rounds: ReviewRounds,
}

// How many change requests people other than a pull request's author made on it, each one round,
// or why that cannot be counted.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ReviewRounds {
    Counted { rounds: u64 },
    Unknown { reason: &'static str },
}

pub(super) async fn engineering_flow_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    repositories: &[GithubRepositoryRef],
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    if !(1..=100).contains(&repositories.len()) || !repository_refs_valid(repositories) {
        return Err(GithubFailure::BadRepositoryRef);
    }
    let mut ctx = begin_pull(client, api_base, state, on_progress).await?;
    ctx.repository_budget = Some(Mutex::new(RepositoryBudget::new(ENGINEERING_REQUEST_CAP)));
    let outcome = engineering_flow_body(&ctx, repositories).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("engineering_flow_fetch", result.as_ref().err());
    result
}

// The same read of the repositories the last Project read left owed. The page names nothing: the
// slot is taken before the pull takes the floor, so a refusal stamps no generation and supersedes
// no read in flight, and a read that fails does not put it back. The CI read the merged read left
// owed stays owed.
pub(super) async fn project_engineering_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    let pending = {
        let cell = lock_field(&state.cell);
        let mut slot = lock_field(&state.project_engineering_pending);
        slot.take().filter(|pending| pending.epoch == cell.epoch)
    };
    let Some(pending) = pending else {
        return Err(GithubFailure::NothingPending);
    };
    let mut ctx = begin_pull(client, api_base, state, on_progress).await?;
    // A sign-in installed between the check and the pull: its credential is not the one the read
    // was owed under.
    if ctx.epoch != pending.epoch {
        return Err(GithubFailure::NothingPending);
    }
    ctx.repository_budget = Some(Mutex::new(RepositoryBudget::new(ENGINEERING_REQUEST_CAP)));
    let outcome = project_engineering_body(&ctx, pending.repositories).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("project_engineering_fetch", result.as_ref().err());
    result
}

// Every repository's review evidence, then every repository's change evidence. Only a cancel or a
// lost, lapsed or superseded sign-in stops the whole read; anything else costs its own repository
// alone, which then names why it is unavailable. Each reference the page named is first found in
// its installation's repository list, read once per installation.
async fn engineering_flow_body(
    ctx: &PullCtx<'_>,
    repositories: &[GithubRepositoryRef],
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    let preflight = read_repository_budget(ctx).await;
    let mut installations = std::collections::HashMap::new();
    let mut reviewed = Vec::with_capacity(repositories.len());
    let total = repositories.len() as u64;
    ctx.report("reviews", 0, total);
    for repository in repositories {
        let selected = match &preflight {
            Err(failure) => Err(*failure),
            Ok(()) => {
                if let std::collections::hash_map::Entry::Vacant(entry) =
                    installations.entry(repository.installation_id)
                {
                    entry.insert(
                        read_installation_repositories(ctx, repository.installation_id).await,
                    );
                }
                match &installations[&repository.installation_id] {
                    Ok(choices) => Ok(choices
                        .iter()
                        .find(|choice| choice.id == repository.repository_id)
                        .map(|choice| RepositoryConnectionIdentity {
                            id: choice.id.clone(),
                            name_with_owner: choice.name_with_owner.clone(),
                        })),
                    Err(failure) => Err(*failure),
                }
            }
        };
        reviewed.push(read_reviewed(ctx, &repository.repository_id, selected).await?);
        ctx.report("reviews", reviewed.len() as u64, total);
    }
    read_reviewed_changes(ctx, reviewed).await
}

// The Project read's form of the read above: each repository is the one GitHub answered the
// Project read with, so there is no reference to find.
async fn project_engineering_body(
    ctx: &PullCtx<'_>,
    repositories: Vec<RepositoryConnectionIdentity>,
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    let preflight = read_repository_budget(ctx).await;
    let mut reviewed = Vec::with_capacity(repositories.len());
    let total = repositories.len() as u64;
    ctx.report("reviews", 0, total);
    for repository in repositories {
        let repository_id = repository.id.clone();
        let selected = preflight.map(|()| Some(repository));
        reviewed.push(read_reviewed(ctx, &repository_id, selected).await?);
        ctx.report("reviews", reviewed.len() as u64, total);
    }
    read_reviewed_changes(ctx, reviewed).await
}

// One repository once its review read has ended: the id it is answered under, and the repository
// to read, None when its installation no longer lists it and an error when that list or the
// budget's opening read failed.
struct Reviewed {
    repository_id: String,
    selected: Result<Option<RepositoryConnectionIdentity>, GithubFailure>,
    read_at: String,
    reviews: EngineeringReviews,
}

// `readAt` is taken when the review read ends, or the latest instant GitHub's own clock gave its
// pages if that is later, so it covers every instant its pull requests carry.
async fn read_reviewed(
    ctx: &PullCtx<'_>,
    repository_id: &str,
    selected: Result<Option<RepositoryConnectionIdentity>, GithubFailure>,
) -> Result<Reviewed, GithubFailure> {
    let mut latest = String::new();
    let outcome = match &selected {
        Ok(Some(selected)) => read_engineering_pulls(ctx, selected, &mut latest).await,
        Ok(None) => Ok(EngineeringReviews::Unavailable {
            reason: "access",
            reset: None,
        }),
        Err(failure) => Err(*failure),
    };
    let reviews = match outcome {
        Ok(reviews) => reviews,
        Err(failure) if fatal_repository_error(failure) => return Err(failure),
        Err(failure) => {
            let (reason, reset) = unavailable_reason(ctx, failure);
            EngineeringReviews::Unavailable { reason, reset }
        }
    };
    Ok(Reviewed {
        repository_id: repository_id.to_string(),
        selected,
        read_at: github_now().max(latest),
        reviews,
    })
}

async fn read_reviewed_changes(
    ctx: &PullCtx<'_>,
    reviewed: Vec<Reviewed>,
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    let mut permissions = None;
    let mut reads = Vec::with_capacity(reviewed.len());
    let total = reviewed.len() as u64;
    ctx.report("deployments", 0, total);
    for repository in reviewed {
        let changes = match repository.selected {
            Ok(Some(selected)) => {
                if permissions.is_none() {
                    permissions = Some(read_deployment_permissions(ctx).await?);
                }
                let missing = permissions.as_ref().expect("the walk above");
                read_engineering_changes(ctx, &selected, missing).await?
            }
            Ok(None) => changes::EngineeringChanges::unavailable("access", None),
            Err(failure) => {
                let (reason, reset) = unavailable_reason(ctx, failure);
                changes::EngineeringChanges::unavailable(reason, reset)
            }
        };
        reads.push(EngineeringFlowRead {
            repository_id: repository.repository_id,
            read_at: repository.read_at,
            reviews: repository.reviews,
            changes,
        });
        ctx.report("deployments", reads.len() as u64, total);
    }
    ctx.guard()?;
    Ok(reads)
}

// A stop the budget recorded names the ceiling or GitHub's allowance that ended the read, a
// dropped connection names unreachable, a refusal names access, and anything else is a failed read.
fn unavailable_reason(ctx: &PullCtx<'_>, failure: GithubFailure) -> (&'static str, Option<String>) {
    match ctx.repository_stop().filter(|stop| stop.error == failure) {
        Some(stop) if stop.reason == "request-cap" => ("request-cap", None),
        Some(stop) if matches!(stop.reason, "reserve" | "rate-limit") => ("budget", stop.reset),
        _ if failure == GithubFailure::NetworkError => ("unreachable", None),
        _ if matches!(
            failure,
            GithubFailure::Forbidden | GithubFailure::HttpStatus { status: 404 }
        ) =>
        {
            ("access", None)
        }
        _ => ("read-failed", None),
    }
}

// One repository's change evidence, given the accounts that withhold Deployments read. The owner
// is matched case-insensitively, since GitHub logins are, and named in the list's spelling. Only
// a dead credential or a stopped load fails the whole read; any other stop drops what the
// repository's change read had gathered and names why.
async fn read_engineering_changes(
    ctx: &PullCtx<'_>,
    selected: &RepositoryConnectionIdentity,
    missing: &Result<Vec<String>, String>,
) -> Result<changes::EngineeringChanges, GithubFailure> {
    let missing = match missing {
        Ok(missing) => missing,
        Err(list_error) => {
            let fallback = if list_error == "network-error" {
                "unreachable"
            } else {
                "read-failed"
            };
            let (reason, reset) = ctx
                .repository_stop()
                .map_or((fallback, None), |stop| unavailable_reason(ctx, stop.error));
            return Ok(changes::EngineeringChanges::unavailable(reason, reset));
        }
    };
    let name = selected.name_with_owner.as_str();
    let owner = name.split_once('/').map_or(name, |(owner, _)| owner);
    if let Some(login) = missing
        .iter()
        .find(|login| login.eq_ignore_ascii_case(owner))
    {
        return Ok(changes::EngineeringChanges::Unavailable {
            reason: "permission",
            reset: None,
            deployments_missing: vec![login.clone()],
        });
    }
    let exhausted = Mutex::new(None);
    let mut reader = CiReader {
        ctx,
        exhausted: &exhausted,
        repository_stopped: false,
        network_failed: false,
        on_limit: OnRateLimit::Settle,
    };
    let (reason, reset) = match read_changes(&mut reader, selected).await {
        Err(CiStop::Load(failure)) if fatal_repository_error(failure) => return Err(failure),
        _ if reader.network_failed && !reader.repository_stopped => ("unreachable", None),
        Ok(changes) => return Ok(changes),
        Err(CiStop::Load(failure)) => unavailable_reason(ctx, failure),
        Err(_) if reader.repository_stopped => {
            unavailable_reason(ctx, ctx.repository_stop().expect("latched stop").error)
        }
        Err(CiStop::Evidence(CiEvidence::BudgetExhausted { reset })) => ("budget", Some(reset)),
        Err(CiStop::Evidence(_)) => ("read-failed", None),
    };
    Ok(changes::EngineeringChanges::unavailable(reason, reset))
}

// The deployments, the production ones' statuses, the closed pull requests, and the commit lists
// of the latest TRACED_COMMIT_READS traced merges. An answer that names an impossible commit id,
// instant, node id or deployment, repeats an id or number, or leaves a merge without its merge
// commit fails the repository's change read. A commit list GitHub caps, or one it refuses, costs
// that pull request's commit times alone.
async fn read_changes(
    reader: &mut CiReader<'_, '_>,
    selected: &RepositoryConnectionIdentity,
) -> Result<changes::EngineeringChanges, CiStop> {
    let ctx = reader.ctx;
    let repo = RepoPath::new(&selected.name_with_owner).ok_or(CiEvidence::Unreadable)?;
    let (deployments, deployments_capped) =
        read_change_list::<changes::Deployment>(reader, |page| repo.deployments(page)).await?;
    if !changes::valid_deployments(&deployments) {
        return Err(CiEvidence::Unreadable.into());
    }
    let production: Vec<&changes::Deployment> = deployments
        .iter()
        .filter(|deployment| deployment.is_production())
        .collect();
    let mut statuses = std::collections::HashMap::new();
    for batch in production.chunks(DEPLOYMENT_STATUSES_BATCH) {
        let ids: Vec<&str> = batch
            .iter()
            .map(|deployment| deployment.node_id.as_str())
            .collect();
        let (status, headers, body) =
            post_github_query_response(ctx, DEPLOYMENT_STATUSES_QUERY, &json!({ "ids": ids }))
                .await
                .map_err(CiStop::Load)?;
        let Some(data) =
            classify_repository_merged_response(status, &headers, &body).map_err(CiStop::Load)?
        else {
            return Ok(changes::EngineeringChanges::unavailable("access", None));
        };
        let nodes = data["nodes"]
            .as_array()
            .filter(|nodes| nodes.len() == batch.len())
            .ok_or(CiEvidence::Unreadable)?;
        for (deployment, node) in batch.iter().zip(nodes) {
            let read = changes::statuses(deployment, node).ok_or(CiEvidence::Unreadable)?;
            statuses.insert(deployment.id, read);
        }
    }
    let (pulls, pulls_capped) =
        read_change_list::<changes::ClosedPull>(reader, |page| repo.closed_pulls(page)).await?;
    if !changes::valid_pulls(&pulls) {
        return Err(CiEvidence::Unreadable.into());
    }
    let history = changes::History {
        capped: deployments_capped,
        deployments: &deployments,
        statuses: &statuses,
    };
    let mut merges = changes::merges(&pulls, &history);
    for index in changes::commit_reads(&merges, TRACED_COMMIT_READS) {
        let number = merges[index].number;
        let read = match read_pull_commits::<changes::DatedCommit>(reader, &repo, number).await {
            Ok(commits) => Ok(commits),
            Err(CiStop::Evidence(CiEvidence::Capped)) if !reader.repository_stopped => {
                Err("capped")
            }
            Err(CiStop::Evidence(CiEvidence::Unreadable)) if !reader.repository_stopped => {
                Err("unreadable")
            }
            Err(stop) => return Err(stop),
        };
        merges[index].commits_read(read);
    }
    Ok(changes::read(
        github_now(),
        &history,
        &pulls,
        pulls_capped,
        merges,
    ))
}

// Up to CHANGE_LIST_PAGES pages of a list, and whether GitHub had a further page past them.
async fn read_change_list<T: DeserializeOwned>(
    reader: &mut CiReader<'_, '_>,
    path: impl Fn(u32) -> RestPath,
) -> Result<(Vec<T>, bool), CiStop> {
    let mut list = Vec::new();
    for page in 1..=CHANGE_LIST_PAGES {
        let (items, more) = reader.page(&path(page), None).await?;
        list.extend(items);
        if !more {
            return Ok((list, false));
        }
    }
    Ok((list, true))
}

async fn read_engineering_pulls(
    ctx: &PullCtx<'_>,
    selected: &RepositoryConnectionIdentity,
    latest: &mut String,
) -> Result<EngineeringReviews, GithubFailure> {
    let mut pull_requests: Vec<EngineeringPull> = Vec::new();
    let mut ids = std::collections::HashSet::new();
    let mut numbers = std::collections::HashSet::new();
    let mut cursors = std::collections::HashSet::new();
    let mut total = None;
    let mut cursor: Option<String> = None;
    let read = |pull_requests: Vec<EngineeringPull>, capped| EngineeringReviews::Read {
        capped,
        oldest_created_at: pull_requests.iter().map(|pr| pr.created_at.clone()).min(),
        pull_requests,
    };
    for _ in 0..ENGINEERING_PULLS_PAGES {
        let vars = with_cursor(&json!({"repositoryId":selected.id}), cursor.as_deref());
        let (status, headers, body) =
            post_github_query_response(ctx, ENGINEERING_PULLS_QUERY, &vars).await?;
        let arrived = github_now();
        let Some(data) = classify_repository_merged_response(status, &headers, &body)? else {
            return Ok(EngineeringReviews::Unavailable {
                reason: "access",
                reset: None,
            });
        };
        validate_repository_connection_response(&data, selected)?;
        let page = parse_connection_page(pick(&data, &["node", "pullRequests"]))?;
        if page.total > JS_SAFE_INTEGER || page.nodes.len() > ENGINEERING_PULLS_PER_PAGE {
            return Err(GithubFailure::BadPage);
        }
        if total.is_some_and(|prior| prior != page.total) {
            return Err(GithubFailure::InconsistentInventory);
        }
        total = Some(page.total);
        // Everything this page carries happened before its answer arrived, by GitHub's clock,
        // which can run ahead of ours.
        let observed = page
            .nodes
            .iter()
            .filter_map(latest_pull_instant)
            .fold(arrived, |latest, at| latest.max(at.to_string()));
        if observed > *latest {
            latest.clone_from(&observed);
        }
        for node in &page.nodes {
            let pull = read_engineering_pull(node, &observed)?;
            if !ids.insert(pull.id.clone()) || !numbers.insert(pull.number) {
                return Err(GithubFailure::InconsistentInventory);
            }
            pull_requests.push(pull);
        }
        let read_count = pull_requests.len() as u64;
        match page.next_cursor {
            None if read_count == page.total => return Ok(read(pull_requests, false)),
            Some(next) if read_count < page.total && cursors.insert(next.clone()) => {
                cursor = Some(next);
            }
            _ => return Err(GithubFailure::InconsistentInventory),
        }
    }
    Ok(read(pull_requests, true))
}

// The latest instant a pull request node carries: its dates, each review's submission and each
// draft event's time.
fn latest_pull_instant(node: &Value) -> Option<&str> {
    let nodes = |field: &str, key: &'static str| {
        node[field]["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(move |item| github_instant(&item[key]))
    };
    ["createdAt", "mergedAt", "closedAt"]
        .into_iter()
        .filter_map(|key| github_instant(&node[key]))
        .chain(nodes("reviews", "submittedAt"))
        .chain(nodes("draftEvents", "createdAt"))
        .max()
}

// An account as a pull request read names it, its kind and login, or None for a deleted one.
fn pull_actor(value: Option<&Value>) -> Result<Option<(&str, &str)>, GithubFailure> {
    match value.ok_or(GithubFailure::BadPage)? {
        Value::Null => Ok(None),
        account => Ok(Some((
            str_field(account, "__typename").ok_or(GithubFailure::BadPage)?,
            str_field(account, "login")
                .filter(|login| !login.is_empty())
                .ok_or(GithubFailure::BadPage)?,
        ))),
    }
}

fn draft_event_at(event: &ci::DraftEvent) -> &str {
    match event {
        ci::DraftEvent::Ready(at) | ci::DraftEvent::Draft(at) => at,
    }
}

// When the pull request first became ready for review: at opening unless its first event is a
// ready-for-review, None while it has never left draft, and Err when its history repeats an event
// or its last event contradicts the draft flag.
fn first_ready(
    created_at: &str,
    is_draft: bool,
    events: &[ci::DraftEvent],
    read_at: &str,
) -> Result<Option<String>, ci::CiVerdict> {
    // The latest event, the later one of a tie, as `ready_intervals` orders them.
    match events
        .iter()
        .max_by(|a, b| draft_event_at(a).cmp(draft_event_at(b)))
    {
        None if is_draft => return Ok(None),
        Some(ci::DraftEvent::Ready(_)) if is_draft => return Err(ci::CiVerdict::Unreadable),
        Some(ci::DraftEvent::Draft(_)) if !is_draft => return Err(ci::CiVerdict::Unreadable),
        _ => {}
    }
    Ok(ci::ready_intervals(created_at, read_at, events)?
        .first()
        .map(|(start, _)| start.to_string()))
}

// The first review that counts is the earliest submitted one by a person other than the author:
// pending reviews, bots, deleted accounts and the author's own reviews never count. A draft
// history or review list longer than the query reads, or an author no longer known, leaves the
// figure it would decide unknown and names why. Each change request by a person other than the
// author is one review round, so two people sending back the same version count twice; dismissed
// reviews never count.
fn read_engineering_pull(node: &Value, read_at: &str) -> Result<EngineeringPull, GithubFailure> {
    let pull = read_pull_lifecycle(node)?;
    let author = pull_actor(node.get("author"))?.map(|(_, login)| login);
    let reviews = &node["reviews"];
    let reviews_capped = reviews["pageInfo"]
        .get("hasNextPage")
        .and_then(Value::as_bool)
        .ok_or(GithubFailure::BadPage)?;
    let mut first_response: Option<&str> = None;
    let mut rounds = 0;
    for review in reviews
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or(GithubFailure::BadPage)?
    {
        let state = str_field(review, "state")
            .filter(|s| {
                matches!(
                    *s,
                    "PENDING" | "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED"
                )
            })
            .ok_or(GithubFailure::BadPage)?;
        let reviewer = pull_actor(review.get("author"))?;
        if state == "PENDING" {
            continue;
        }
        let submitted = repository_instant(&review["submittedAt"]).ok_or(GithubFailure::BadPage)?;
        let counts = matches!(reviewer, Some(("User", login))
            if author.is_some_and(|author| !login.eq_ignore_ascii_case(author)));
        if counts && first_response.is_none_or(|first| submitted < first) {
            first_response = Some(submitted);
        }
        if counts && state == "CHANGES_REQUESTED" {
            rounds += 1;
        }
    }
    let review_evidence = if reviews_capped {
        Some("reviews-capped")
    } else if author.is_none() {
        Some("author-unknown")
    } else {
        None
    };
    let review_rounds = match review_evidence {
        Some(reason) => ReviewRounds::Unknown { reason },
        None => ReviewRounds::Counted { rounds },
    };
    let first_response = first_response.filter(|_| review_evidence.is_none());
    let draft = &node["draftEvents"];
    let draft_capped = draft["pageInfo"]
        .get("hasNextPage")
        .and_then(Value::as_bool);
    let (ready_at, history_evidence, returned_to_draft) =
        match (parse_draft_event_nodes(draft), draft_capped) {
            (Some(_), Some(true)) => (None, Some("draft-history-capped"), false),
            (Some(events), Some(false)) => {
                match first_ready(pull.created_at, pull.is_draft, &events, read_at) {
                    Ok(ready_at) => {
                        let until = first_response.unwrap_or(read_at);
                        let returned = ready_at.as_deref().is_some_and(|ready| {
                            events.iter().any(|event| {
                                matches!(event, ci::DraftEvent::Draft(at)
                                if ready < at.as_str() && at.as_str() < until)
                            })
                        });
                        (ready_at, None, returned)
                    }
                    Err(_) => (None, Some("draft-history-unreadable"), false),
                }
            }
            _ => (None, Some("draft-history-unreadable"), false),
        };
    Ok(EngineeringPull {
        id: pull.id.into(),
        number: pull.number,
        state: pull.state.into(),
        created_at: pull.created_at.into(),
        ready_at,
        first_response_at: first_response.map(str::to_string),
        returned_to_draft,
        merged_at: pull.merged_at.map(str::to_string),
        closed_at: pull.closed_at.map(str::to_string),
        evidence: history_evidence.or(review_evidence).unwrap_or("read"),
        review_rounds,
    })
}

// Which accounts withhold Deployments read, or why the list could not be read.
async fn read_deployment_permissions(
    ctx: &PullCtx<'_>,
) -> Result<Result<Vec<String>, String>, GithubFailure> {
    Ok(read_installations(ctx)
        .await?
        .map(|installations| lacking(&installations, |grants| &grants.deployments)))
}

// A pull request's identity and lifecycle as every pull request inventory reads them: a known
// state carrying exactly the terminal dates it implies, none before the pull request opened.
pub(super) struct PullLifecycle<'a> {
    pub(super) id: &'a str,
    pub(super) number: u64,
    pub(super) state: &'a str,
    pub(super) is_draft: bool,
    pub(super) created_at: &'a str,
    pub(super) closed_at: Option<&'a str>,
    pub(super) merged_at: Option<&'a str>,
}

pub(super) fn read_pull_lifecycle(node: &Value) -> Result<PullLifecycle<'_>, GithubFailure> {
    let id = repository_node_id(&node["id"]).ok_or(GithubFailure::BadPage)?;
    let number = safe_positive(&node["number"]).ok_or(GithubFailure::BadPage)?;
    let state = str_field(node, "state")
        .filter(|s| matches!(*s, "OPEN" | "CLOSED" | "MERGED"))
        .ok_or(GithubFailure::BadPage)?;
    let is_draft = node["isDraft"].as_bool().ok_or(GithubFailure::BadPage)?;
    let created_at = repository_instant(&node["createdAt"]).ok_or(GithubFailure::BadPage)?;
    let closed_at = match node.get("closedAt") {
        Some(Value::Null) => None,
        Some(value) => Some(repository_instant(value).ok_or(GithubFailure::BadPage)?),
        None => return Err(GithubFailure::BadPage),
    };
    let merged_at = match node.get("mergedAt") {
        Some(Value::Null) => None,
        Some(value) => Some(repository_instant(value).ok_or(GithubFailure::BadPage)?),
        None => return Err(GithubFailure::BadPage),
    };
    let coherent = match (state, closed_at, merged_at) {
        ("OPEN", None, None) => true,
        ("CLOSED", Some(closed), None) => closed >= created_at,
        ("MERGED", Some(closed), Some(merged)) => merged >= created_at && closed >= merged,
        _ => false,
    };
    if !coherent {
        return Err(GithubFailure::BadPage);
    }
    Ok(PullLifecycle {
        id,
        number,
        state,
        is_draft,
        created_at,
        closed_at,
        merged_at,
    })
}

#[cfg(test)]
mod tests;
