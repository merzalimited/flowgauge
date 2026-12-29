// The repository pull: the installed repositories inventory, and the repository read that answers
// each selected repository's issues and permission list, then the merged pull request read and the
// CI read that follow it, each taking what the one before left in the session.

use std::path::Path;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Value};

use crate::sync::lock_field;

use super::project::ISSUE_LABELS;
use super::{
    apply_closing_evidence, begin_pull, ci_route, classify_status, closing_ci_subjects,
    collect_connection, earliest_budget_reset, fatal_repository_error, has_next_page,
    merged_closing_reviews, node_id, parse_closing_prs, parse_connection_page, pick,
    post_github_query_response, pull_is_current, rate_limit_detail, read_ci_permissions,
    read_ci_saved, read_merged_pulls, read_repository_budget, repository_instant,
    repository_node_id, repository_refs_valid, rest_get, rest_path, safe_positive,
    settle_project_fetch, str_field, validate_repository_connection_response, with_cursor,
    CiCacheNote, CiEvidence, CiPermissions, CiSubject, CiUpdate, CiWindow, ClosingPrs,
    ConnectionRead, GithubFailure, GithubProjectProgress, GithubRepositoryChoice,
    GithubRepositoryRef, GithubSession, Identity, LimitClock, OnRateLimit, PullCtx, RepoPath,
    RepositoryBudget, RepositoryConnectionIdentity, RevertRecord, ReviewEvidence,
    DETAIL_PROGRESS_STEP, INSTALLATIONS_PAGE_CAP, JS_SAFE_INTEGER, REPOSITORY_REQUEST_CAP,
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoriesRead {
    reads: Vec<GithubRepositoryRead>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    quality_limits: Vec<RepositoryQualityLimit>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RepositoryQualityLimit {
    repository_id: String,
    reason: &'static str,
    stages: Vec<&'static str>,
    reset: Option<String>,
    retry_after_seconds: Option<u64>,
}

#[derive(Clone)]
struct RepositoryCore {
    repository: GithubRepositoryChoice,
    issues: Vec<GithubRepositoryIssue>,
}

// A combined read's failure: the kind and its context, beside the place in the list of the
// repository it names, or null when it names none.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoriesFailure {
    pub(super) repository_index: Option<usize>,
    #[serde(flatten)]
    pub(super) failure: GithubFailure,
}

impl From<GithubFailure> for GithubRepositoriesFailure {
    fn from(failure: GithubFailure) -> Self {
        Self {
            repository_index: None,
            failure,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryRead {
    repository: GithubRepositoryChoice,
    read_at: String,
    issues: Vec<GithubRepositoryIssue>,
    ci_permissions: CiPermissions,
    ci_budget_reset: Option<String>,
    merged_pull_requests: RepositoryMergedPulls,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum RepositoryMergedPulls {
    Read {
        read_count: u64,
        total_count: u64,
        unlinked_count: u64,
        capped: bool,
        #[serde(skip)]
        budget_stopped: bool,
    },
    Unavailable {
        reason: &'static str,
    },
    // Stage one's answer: github_repository_merged_fetch reads the summary.
    NotRead,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryIssue {
    id: String,
    number: u64,
    title: String,
    created_at: String,
    updated_at: String,
    closed_at: Option<String>,
    state: String,
    state_reason: Option<String>,
    repository_id: String,
    repository: String,
    issue_type: Option<String>,
    sub_issue_count: u64,
    labels: Vec<String>,
    #[serde(serialize_with = "serialize_stage_one_closing_prs")]
    closing_prs: Option<ClosingPrs>,
}

// Stage one answers each closing pull request as the issue read gave it; its reverts and CI
// evidence arrive with the merged stage's updates (github_repository_merged_fetch, or
// github_project_merged_fetch for a Project).
pub(super) fn serialize_stage_one_closing_prs<S: serde::Serializer>(
    closing_prs: &Option<ClosingPrs>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StageOnePrs<'a> {
        merged_at: &'a Option<String>,
        capped: bool,
        reviews: Vec<StageOneReview<'a>>,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StageOneReview<'a> {
        id: &'a str,
        number: u64,
        repository: &'a str,
        merged_at: &'a Option<String>,
        review: &'a ReviewEvidence,
    }
    closing_prs
        .as_ref()
        .map(|prs| StageOnePrs {
            merged_at: &prs.merged_at,
            capped: prs.capped,
            reviews: prs
                .reviews
                .iter()
                .map(|pr| StageOneReview {
                    id: &pr.id,
                    number: pr.number,
                    repository: &pr.repository,
                    merged_at: &pr.merged_at,
                    review: &pr.review,
                })
                .collect(),
        })
        .serialize(serializer)
}

const REPOSITORY_ISSUES_QUERY: &str = "query($repositoryId:ID!,$cursor:String){ \
  node(id:$repositoryId){ ... on Repository{ id nameWithOwner \
  issues(first:100,after:$cursor,states:[OPEN,CLOSED],orderBy:{field:CREATED_AT,direction:ASC}){ \
  totalCount pageInfo{ hasNextPage endCursor } nodes{ id number title \
  createdAt updatedAt closedAt state stateReason repository{ id nameWithOwner } \
  issueType{ name } subIssuesSummary{ total } \
  labels(first:100){ totalCount pageInfo{ hasNextPage endCursor } nodes{ id name } } \
  closedByPullRequestsReferences(first:10,includeClosedPrs:true){ totalCount nodes{ id number repository{ nameWithOwner } mergedAt body } } } } } } }";

const REPOSITORY_MERGED_PULLS_QUERY: &str = "query($repositoryId:ID!,$cursor:String){ \
  node(id:$repositoryId){ ... on Repository{ id nameWithOwner \
  pullRequests(first:100,after:$cursor,states:[MERGED],orderBy:{field:CREATED_AT,direction:DESC}){ \
  totalCount pageInfo{ hasNextPage endCursor } nodes{ id number mergedAt repository{ id nameWithOwner } \
  closingIssuesReferences(first:1){ totalCount nodes{ id } pageInfo{ hasNextPage endCursor } } } } } } }";
// Pages of a hundred read of a repository's merged pull requests; a further page leaves the
// summary capped.
pub(super) const REPOSITORY_MERGED_PAGES: u32 = 10;

async fn read_repository_merged_pulls(
    ctx: &PullCtx<'_>,
    selected: &GithubRepositoryChoice,
) -> Result<RepositoryMergedPulls, GithubFailure> {
    match read_repository_merged_pages(ctx, selected).await {
        Err(failure) if ctx.repository_budget.is_some() && !fatal_repository_error(failure) => {
            Ok(RepositoryMergedPulls::Unavailable {
                reason: if matches!(
                    failure,
                    GithubFailure::Forbidden | GithubFailure::HttpStatus { status: 404 }
                ) {
                    "access"
                } else {
                    "read-failed"
                },
            })
        }
        outcome => outcome,
    }
}

async fn read_repository_merged_pages(
    ctx: &PullCtx<'_>,
    selected: &GithubRepositoryChoice,
) -> Result<RepositoryMergedPulls, GithubFailure> {
    let expected = RepositoryConnectionIdentity {
        id: selected.id.clone(),
        name_with_owner: selected.name_with_owner.clone(),
    };
    let mut total = None;
    let mut read_count = 0;
    let mut unlinked_count = 0;
    let mut cursor: Option<String> = None;
    let mut cursors = std::collections::HashSet::new();
    let mut ids = std::collections::HashSet::new();
    let mut numbers = std::collections::HashSet::new();
    let mut page_number = 0;
    loop {
        page_number += 1;
        let vars = with_cursor(&json!({"repositoryId":selected.id}), cursor.as_deref());
        let response = post_github_query_response(ctx, REPOSITORY_MERGED_PULLS_QUERY, &vars).await;
        let (status, headers, body) = match response {
            Ok(response) => response,
            Err(failure) if !fatal_repository_error(failure) && ctx.repository_budget.is_some() => {
                if ctx.repository_stop().is_some() {
                    return Ok(match total {
                        Some(total_count) => RepositoryMergedPulls::Read {
                            read_count,
                            total_count,
                            unlinked_count,
                            capped: true,
                            budget_stopped: true,
                        },
                        None => RepositoryMergedPulls::Unavailable { reason: "budget" },
                    });
                }
                return Ok(RepositoryMergedPulls::Unavailable {
                    reason: "read-failed",
                });
            }
            Err(failure) => return Err(failure),
        };
        let Some(data) = classify_repository_merged_response(status, &headers, &body)? else {
            return Ok(RepositoryMergedPulls::Unavailable { reason: "access" });
        };
        validate_repository_connection_response(&data, &expected)?;
        let page = parse_connection_page(pick(&data, &["node", "pullRequests"]))?;
        if page.total > JS_SAFE_INTEGER || page.nodes.len() > 100 {
            return Err(GithubFailure::BadPage);
        }
        if total.is_some_and(|prior| prior != page.total) {
            return Err(GithubFailure::InconsistentInventory);
        }
        total = Some(page.total);
        for node in &page.nodes {
            match node_id(node) {
                Identity::Known(id) if ids.insert(id.to_string()) => {}
                _ => return Err(GithubFailure::InconsistentInventory),
            }
            repository_node_id(&node["id"]).ok_or(GithubFailure::BadPage)?;
            let number = safe_positive(&node["number"]).ok_or(GithubFailure::BadPage)?;
            if !numbers.insert(number) {
                return Err(GithubFailure::InconsistentInventory);
            }
            repository_instant(&node["mergedAt"]).ok_or(GithubFailure::BadPage)?;
            if str_field(&node["repository"], "id") != Some(&selected.id)
                || str_field(&node["repository"], "nameWithOwner")
                    != Some(&selected.name_with_owner)
            {
                return Err(GithubFailure::InconsistentInventory);
            }
            let links = parse_connection_page(&node["closingIssuesReferences"])?;
            if links.total > JS_SAFE_INTEGER
                || links.nodes.len() as u64 != links.total.min(1)
                || links.next_cursor.is_some() != (links.total > 1)
            {
                return Err(GithubFailure::BadPage);
            }
            if links.total == 0 {
                unlinked_count += 1;
            } else {
                repository_node_id(&links.nodes[0]["id"]).ok_or(GithubFailure::BadPage)?;
            }
            read_count += 1;
        }
        if read_count > page.total {
            return Err(GithubFailure::InconsistentInventory);
        }
        let Some(next) = page.next_cursor else {
            if read_count != page.total {
                return Err(GithubFailure::InconsistentInventory);
            }
            ctx.guard()?;
            return Ok(RepositoryMergedPulls::Read {
                read_count,
                total_count: page.total,
                unlinked_count,
                capped: false,
                budget_stopped: false,
            });
        };
        if read_count >= page.total || !cursors.insert(next.clone()) {
            return Err(GithubFailure::InconsistentInventory);
        }
        if page_number == REPOSITORY_MERGED_PAGES {
            ctx.guard()?;
            return Ok(RepositoryMergedPulls::Read {
                read_count,
                total_count: page.total,
                unlinked_count,
                capped: true,
                budget_stopped: false,
            });
        }
        cursor = Some(next);
    }
}

pub(super) async fn repositories_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    repositories: &[GithubRepositoryRef],
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<GithubRepositoriesRead, GithubRepositoriesFailure> {
    if !(2..=100).contains(&repositories.len()) || !repository_refs_valid(repositories) {
        return Err(GithubFailure::BadRepositoryRef.into());
    }
    let mut ctx = begin_pull(client, api_base, state, on_progress).await?;
    ctx.repository_budget = Some(Mutex::new(RepositoryBudget::new(REPOSITORY_REQUEST_CAP)));
    let result = repositories_fetch_walk(&mut ctx, state, repositories).await;
    ctx.log_read(
        "repositories_fetch",
        result.as_ref().err().map(|failure| &failure.failure),
    );
    result
}

async fn repositories_fetch_walk(
    ctx: &mut PullCtx<'_>,
    state: &GithubSession,
    repositories: &[GithubRepositoryRef],
) -> Result<GithubRepositoriesRead, GithubRepositoriesFailure> {
    let preflight = read_repository_budget(ctx).await;
    settle_project_fetch(state, ctx.epoch, &ctx.token, preflight)?;
    let mut installations = std::collections::HashMap::new();
    let mut selected = Vec::with_capacity(repositories.len());
    for (index, repository) in repositories.iter().enumerate() {
        let outcome = async {
            if let std::collections::hash_map::Entry::Vacant(entry) =
                installations.entry(repository.installation_id)
            {
                entry
                    .insert(read_installation_repositories(ctx, repository.installation_id).await?);
            }
            let choice = installations[&repository.installation_id]
                .iter()
                .find(|choice| choice.id == repository.repository_id)
                .ok_or(GithubFailure::RepositoryUnreadable)?;
            if !choice.has_issues {
                return Err(GithubFailure::RepositoryIssuesDisabled);
            }
            Ok(choice.clone())
        }
        .await;
        selected.push(
            settle_project_fetch(state, ctx.epoch, &ctx.token, outcome).map_err(|failure| {
                GithubRepositoriesFailure {
                    repository_index: Some(index),
                    failure,
                }
            })?,
        );
    }
    let mut cores = Vec::with_capacity(selected.len());
    for (index, repository) in selected.into_iter().enumerate() {
        let outcome = read_repository_core(ctx, &repository).await;
        let issues =
            settle_project_fetch(state, ctx.epoch, &ctx.token, outcome).map_err(|failure| {
                GithubRepositoriesFailure {
                    repository_index: Some(index),
                    failure,
                }
            })?;
        cores.push(RepositoryCore { repository, issues });
    }
    let outcome = finish_repository_stage_one(ctx, cores).await;
    settle_project_fetch(state, ctx.epoch, &ctx.token, outcome).map_err(Into::into)
}

pub(super) async fn repository_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    installation_id: u64,
    repository_id: &str,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<GithubRepositoryRead, GithubFailure> {
    if installation_id == 0
        || installation_id > JS_SAFE_INTEGER
        || repository_node_id(&json!(repository_id)).is_none()
    {
        return Err(GithubFailure::BadRepositoryRef);
    }
    let mut ctx = begin_pull(client, api_base, state, on_progress).await?;
    let outcome = repository_fetch_body(&mut ctx, installation_id, repository_id).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("repository_fetch", result.as_ref().err());
    result
}

async fn repository_fetch_body(
    ctx: &mut PullCtx<'_>,
    installation_id: u64,
    repository_id: &str,
) -> Result<GithubRepositoryRead, GithubFailure> {
    let selected = read_installation_repositories(ctx, installation_id)
        .await?
        .into_iter()
        .find(|r| r.id == repository_id)
        .ok_or(GithubFailure::RepositoryUnreadable)?;
    if !selected.has_issues {
        return Err(GithubFailure::RepositoryIssuesDisabled);
    }
    let issues = read_repository_core(ctx, &selected).await?;
    let core = RepositoryCore {
        repository: selected,
        issues,
    };
    let read = finish_repository_stage_one(ctx, vec![core]).await?;
    Ok(read
        .reads
        .into_iter()
        .next()
        .expect("one repository was read"))
}

async fn read_repository_core(
    ctx: &PullCtx<'_>,
    selected: &GithubRepositoryChoice,
) -> Result<Vec<GithubRepositoryIssue>, GithubFailure> {
    let connection = ConnectionRead {
        query: REPOSITORY_ISSUES_QUERY,
        path: &["node", "issues"],
        phase: Some("issues"),
        identity: node_id,
        expected_repository: Some(RepositoryConnectionIdentity {
            id: selected.id.clone(),
            name_with_owner: selected.name_with_owner.clone(),
        }),
    };
    let nodes =
        collect_connection(ctx, &connection, &json!({"repositoryId":selected.id}), None).await?;
    ctx.guard()?;
    let mut issues = Vec::with_capacity(nodes.len());
    let mut numbers = std::collections::HashSet::new();
    ctx.report("details", 0, nodes.len() as u64);
    for node in &nodes {
        ctx.guard()?;
        let issue = read_repository_issue(ctx, node, selected).await?;
        if !numbers.insert(issue.number) {
            return Err(GithubFailure::InconsistentInventory);
        }
        issues.push(issue);
        if (issues.len() as u64).is_multiple_of(DETAIL_PROGRESS_STEP) || issues.len() == nodes.len()
        {
            ctx.report("details", issues.len() as u64, nodes.len() as u64);
        }
    }
    Ok(issues)
}

// Stage one of a repository load answers the issues and the permission list before any merged
// pull request is read, and leaves the rest of the load to github_repository_merged_fetch. The
// closing pull requests are checked for conflicting copies here, so a corrupt read fails before
// it answers.
async fn finish_repository_stage_one(
    ctx: &mut PullCtx<'_>,
    cores: Vec<RepositoryCore>,
) -> Result<GithubRepositoriesRead, GithubFailure> {
    merged_closing_reviews(
        cores
            .iter()
            .flat_map(|core| &core.issues)
            .filter_map(|issue| issue.closing_prs.as_ref()),
    )?;
    let ci_permissions = read_ci_permissions(ctx).await?;
    // Stage one can already report a budget stop against CI. Keep that same window for the
    // merged read so a boundary merge cannot change eligibility between the two answers.
    let window = CiWindow::at_read();
    let members: Vec<_> = cores
        .iter()
        .map(|core| repository_ci_member(&core.repository.id, &core.issues, false, &window))
        .collect();
    let quality_limits = repository_quality_limits(ctx, &ci_permissions, &members);
    ctx.guard()?;
    remember_repository_merged(ctx, cores.clone(), ci_permissions.clone(), window);
    let reads = cores
        .into_iter()
        .map(|core| GithubRepositoryRead {
            repository: core.repository,
            read_at: ctx.started_at.clone(),
            issues: core.issues,
            ci_permissions: ci_permissions.clone(),
            ci_budget_reset: None,
            merged_pull_requests: RepositoryMergedPulls::NotRead,
        })
        .collect();
    Ok(GithubRepositoriesRead {
        reads,
        quality_limits,
    })
}

// A stop's limit for each member it cost evidence. One function for the three commands, so each
// later stage's answer repeats what the stage before it reported and adds what its own walk left
// unread.
fn repository_quality_limits(
    ctx: &PullCtx<'_>,
    permissions: &CiPermissions,
    members: &[RepositoryCiMember],
) -> Vec<RepositoryQualityLimit> {
    let Some(stop) = ctx.repository_stop() else {
        return Vec::new();
    };
    let permissions_stopped = matches!(permissions, CiPermissions::Unreadable { unreadable }
        if unreadable == "repository-budget-stopped");
    let budget = lock_field(
        ctx.repository_budget
            .as_ref()
            .expect("aggregate budget exists"),
    );
    members
        .iter()
        .filter_map(|member| {
            let mut stages = Vec::new();
            if permissions_stopped {
                stages.push("permissions");
            }
            if member.merged_stage {
                stages.push("merged-pulls");
            }
            if member
                .merged
                .iter()
                .any(|(id, _, _)| budget.unfinished_details.contains(id))
            {
                stages.push("pull-details");
            }
            if member.merged.iter().any(|(id, repository, eligible)| {
                *eligible
                    && (permissions_stopped
                        || budget.unfinished_ci.contains(id)
                        || (budget.unfinished_details.contains(id)
                            && ci_route(permissions, repository).is_some()))
            }) {
                stages.push("ci");
            }
            (!stages.is_empty()).then(|| RepositoryQualityLimit {
                repository_id: member.repository_id.clone(),
                reason: stop.reason,
                stages,
                reset: stop.reset.clone(),
                retry_after_seconds: stop.retry_after_seconds,
            })
        })
        .collect()
}

async fn read_repository_issue(
    ctx: &PullCtx<'_>,
    node: &Value,
    selected: &GithubRepositoryChoice,
) -> Result<GithubRepositoryIssue, GithubFailure> {
    let id = repository_node_id(&node["id"]).ok_or(GithubFailure::BadPage)?;
    let number = safe_positive(&node["number"]).ok_or(GithubFailure::BadPage)?;
    let title = str_field(node, "title").ok_or(GithubFailure::BadPage)?;
    let created_at = repository_instant(&node["createdAt"]).ok_or(GithubFailure::BadPage)?;
    let updated_at = repository_instant(&node["updatedAt"]).ok_or(GithubFailure::BadPage)?;
    let state = str_field(node, "state")
        .filter(|s| matches!(*s, "OPEN" | "CLOSED"))
        .ok_or(GithubFailure::BadPage)?;
    let state_reason = match node.get("stateReason") {
        Some(Value::Null) => None,
        Some(Value::String(reason))
            if matches!(
                reason.as_str(),
                "COMPLETED" | "NOT_PLANNED" | "DUPLICATE" | "REOPENED"
            ) =>
        {
            Some(reason.clone())
        }
        _ => return Err(GithubFailure::BadPage),
    };
    let closed_at = match (state, node.get("closedAt")) {
        ("OPEN", Some(Value::Null)) => None,
        ("CLOSED", Some(value)) => {
            let closed = repository_instant(value).ok_or(GithubFailure::BadPage)?;
            if closed < created_at {
                return Err(GithubFailure::BadPage);
            }
            Some(closed.to_string())
        }
        _ => return Err(GithubFailure::BadPage),
    };
    let repository_id = str_field(&node["repository"], "id").ok_or(GithubFailure::BadPage)?;
    let repository =
        str_field(&node["repository"], "nameWithOwner").ok_or(GithubFailure::BadPage)?;
    if repository_id != selected.id || repository != selected.name_with_owner {
        return Err(GithubFailure::InconsistentInventory);
    }
    let issue_type = match node.get("issueType") {
        Some(Value::Null) => None,
        Some(value) => Some(
            str_field(value, "name")
                .ok_or(GithubFailure::BadPage)?
                .to_string(),
        ),
        None => return Err(GithubFailure::BadPage),
    };
    let sub_issue_count = node["subIssuesSummary"]["total"]
        .as_u64()
        .ok_or(GithubFailure::BadPage)?;
    let labels =
        collect_connection(ctx, &ISSUE_LABELS, &json!({"id":id}), Some(&node["labels"])).await?;
    let mut names = Vec::with_capacity(labels.len());
    for label in labels {
        repository_node_id(&label["id"]).ok_or(GithubFailure::BadPage)?;
        names.push(
            str_field(&label, "name")
                .ok_or(GithubFailure::BadPage)?
                .to_string(),
        );
    }
    ctx.guard()?;
    Ok(GithubRepositoryIssue {
        id: id.into(),
        number,
        title: title.into(),
        created_at: created_at.into(),
        updated_at: updated_at.into(),
        closed_at,
        state: state.into(),
        state_reason,
        repository_id: repository_id.into(),
        repository: repository.into(),
        issue_type,
        sub_issue_count,
        labels: names,
        closing_prs: parse_closing_prs(&node["closedByPullRequestsReferences"])?,
    })
}

const REPOSITORIES_PAGE_CAP: u32 = 1_000;
fn inventory_total(body: &Value, previous: Option<u64>) -> Result<u64, GithubFailure> {
    let total = body["total_count"].as_u64().ok_or(GithubFailure::BadPage)?;
    if previous.is_some_and(|n| n != total) {
        return Err(GithubFailure::InconsistentInventory);
    }
    Ok(total)
}

async fn read_repository_installations(ctx: &PullCtx<'_>) -> Result<Vec<u64>, GithubFailure> {
    let mut ids = Vec::new();
    let mut total = None;
    let mut seen = std::collections::HashSet::new();
    for page in 1..=INSTALLATIONS_PAGE_CAP {
        let (status, headers, body) = rest_get(ctx, &rest_path::installations(page)).await?;
        classify_status(status, &headers)?;
        let expected = inventory_total(&body, total)?;
        total = Some(expected);
        let installations = body["installations"]
            .as_array()
            .ok_or(GithubFailure::BadPage)?;
        for installation in installations {
            let id = safe_positive(&installation["id"]).ok_or(GithubFailure::BadPage)?;
            if !seen.insert(id) {
                return Err(GithubFailure::InconsistentInventory);
            }
            ids.push(id);
        }
        ctx.report("installations", ids.len() as u64, expected);
        if !has_next_page(&headers) {
            return if ids.len() as u64 == expected {
                Ok(ids)
            } else {
                Err(GithubFailure::InconsistentInventory)
            };
        }
        if installations.is_empty() || ids.len() as u64 >= expected {
            return Err(GithubFailure::InconsistentInventory);
        }
    }
    Err(GithubFailure::RepositoryInventoryIncomplete)
}

pub(super) async fn read_installation_repositories(
    ctx: &PullCtx<'_>,
    installation_id: u64,
) -> Result<Vec<GithubRepositoryChoice>, GithubFailure> {
    let mut repositories = Vec::new();
    let mut total = None;
    let mut seen = std::collections::HashSet::new();
    for page in 1..=REPOSITORIES_PAGE_CAP {
        let path = rest_path::installation_repositories(installation_id, page);
        let (status, headers, body) = rest_get(ctx, &path).await?;
        classify_status(status, &headers)?;
        let expected = inventory_total(&body, total)?;
        total = Some(expected);
        let nodes = body["repositories"]
            .as_array()
            .ok_or(GithubFailure::BadPage)?;
        for node in nodes {
            let id = repository_node_id(&node["node_id"]).ok_or(GithubFailure::BadPage)?;
            let name = str_field(node, "full_name").ok_or(GithubFailure::BadPage)?;
            RepoPath::new(name).ok_or(GithubFailure::BadPage)?;
            if !seen.insert(id.to_string()) {
                return Err(GithubFailure::InconsistentInventory);
            }
            repositories.push(GithubRepositoryChoice {
                installation_id,
                id: id.into(),
                name_with_owner: name.into(),
                is_private: node["private"].as_bool().ok_or(GithubFailure::BadPage)?,
                is_archived: node["archived"].as_bool().ok_or(GithubFailure::BadPage)?,
                has_issues: node["has_issues"].as_bool().ok_or(GithubFailure::BadPage)?,
            });
        }
        ctx.report("repositories", repositories.len() as u64, expected);
        if !has_next_page(&headers) {
            return if repositories.len() as u64 == expected {
                Ok(repositories)
            } else {
                Err(GithubFailure::InconsistentInventory)
            };
        }
        if nodes.is_empty() || repositories.len() as u64 >= expected {
            return Err(GithubFailure::InconsistentInventory);
        }
    }
    Err(GithubFailure::RepositoryInventoryIncomplete)
}

pub(super) async fn repositories_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<Vec<GithubRepositoryChoice>, GithubFailure> {
    let ctx = begin_pull(client, api_base, state, on_progress).await?;
    let outcome = async {
        let mut repositories = Vec::new();
        for installation_id in read_repository_installations(&ctx).await? {
            repositories.extend(read_installation_repositories(&ctx, installation_id).await?);
        }
        ctx.guard()?;
        Ok(repositories)
    }
    .await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("repositories", result.as_ref().err());
    result
}

// A merged inventory is unavailable only when the entire error array describes access refusals.
pub(super) fn classify_repository_merged_response(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &Value,
) -> Result<Option<Value>, GithubFailure> {
    classify_status(status, headers)?;
    let envelope = body.as_object().ok_or(GithubFailure::BadJson)?;
    if let Some(errors) = envelope.get("errors") {
        let errors = errors.as_array().ok_or(GithubFailure::BadJson)?;
        if errors
            .iter()
            .any(|error| str_field(error, "type") == Some("RATE_LIMITED"))
        {
            return Err(rate_limit_detail(headers));
        }
        if !errors.is_empty() {
            return if errors.iter().all(|error| {
                matches!(
                    str_field(error, "type"),
                    Some("FORBIDDEN" | "NOT_FOUND" | "INSUFFICIENT_SCOPES")
                )
            }) {
                Ok(None)
            } else {
                Err(GithubFailure::QueryError)
            };
        }
    }
    let data = envelope
        .get("data")
        .filter(|data| data.is_object())
        .ok_or(GithubFailure::BadJson)?;
    Ok(Some(data.clone()))
}

// `merged_at` has `github_instant`'s fixed shape, so string order is time order. The number and
// the repository settle a tie, so the order never depends on the order the issues were read in.
fn newest_merged_first(subjects: &mut [CiSubject]) {
    subjects.sort_by(|a, b| {
        b.merged_at
            .cmp(&a.merged_at)
            .then(b.number.cmp(&a.number))
            .then_with(|| a.repository.cmp(&b.repository))
    });
}

// ---- The repository merged read -------------------------------------------------------------
//
// A repository read answers its issues before any merged pull request is read, so the first
// figures do not wait for them. It leaves its issues here, and github_repository_merged_fetch
// reads the merged pull requests once the dashboard is up: the page never names what to read, so
// the read can only spend the credential on what this process already chose. It is one load with
// the read before it, so a combined read's budget, with any stop already latched, moves here and
// carries on.

// Up to 49 merged pull requests cost one GraphQL point, and GitHub ends any request it takes over
// ten seconds to answer. The Project read keeps PROJECT_MERGED_PULLS_BATCH, which its point budget
// counts.
pub(super) const REPOSITORY_MERGED_PULLS_BATCH: usize = 25;

// Memory only, and no Debug like the session.
pub(super) struct RepositoryMergedPending {
    epoch: u64,
    cores: Vec<RepositoryCore>,
    permissions: CiPermissions,
    window: CiWindow,
    budget: Option<RepositoryBudget>,
}

// Each read replaces what the last one left, and a new repository read owes no CI read until its
// merged read has run. Only a read still current writes, under the lock a disconnect clears the
// slots under.
fn remember_repository_merged(
    ctx: &mut PullCtx<'_>,
    cores: Vec<RepositoryCore>,
    permissions: CiPermissions,
    window: CiWindow,
) {
    let pending = RepositoryMergedPending {
        epoch: ctx.epoch,
        cores,
        permissions,
        window,
        budget: ctx
            .repository_budget
            .take()
            .map(|budget| budget.into_inner().unwrap_or_else(|e| e.into_inner())),
    };
    let cell = lock_field(&ctx.state.cell);
    if pull_is_current(&cell, ctx.state, ctx.epoch, ctx.generation) {
        *lock_field(&ctx.state.repository_merged_pending) = Some(pending);
        *lock_field(&ctx.state.repository_ci_pending) = None;
    }
}

// What the merged read hands the page: each member's merged pull request summary, the combined
// limits that replace what stage one reported, and the reverts and CI evidence of every closing
// pull request, merged or not, once each.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryMergedRead {
    repositories: Vec<RepositoryMergedSummary>,
    quality_limits: Vec<RepositoryQualityLimit>,
    updates: Vec<ClosingEvidenceUpdate>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RepositoryMergedSummary {
    repository_id: String,
    merged_pull_requests: RepositoryMergedPulls,
    ci_budget_reset: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ClosingEvidenceUpdate {
    pub(super) id: String,
    pub(super) reverts: Option<Vec<RevertRecord>>,
    pub(super) reverts_capped: bool,
    pub(super) ci: Option<CiEvidence>,
}

// The slot is taken before the pull takes the floor, so a refusal stamps no generation and
// supersedes no read in flight. A read that fails does not put it back: the page asks for a load.
pub(super) async fn repository_merged_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
) -> Result<GithubRepositoryMergedRead, GithubFailure> {
    let pending = {
        let cell = lock_field(&state.cell);
        let mut slot = lock_field(&state.repository_merged_pending);
        slot.take().filter(|pending| pending.epoch == cell.epoch)
    };
    let Some(pending) = pending else {
        return Err(GithubFailure::NothingPending);
    };
    let mut ctx = begin_pull(client, api_base, state, &|_| {}).await?;
    // A sign-in installed between the check and the pull: its credential is not the one the read
    // was owed under.
    if ctx.epoch != pending.epoch {
        return Err(GithubFailure::NothingPending);
    }
    ctx.repository_budget = pending.budget.map(Mutex::new);
    let outcome =
        repository_merged_fetch_body(&mut ctx, pending.cores, pending.permissions, pending.window)
            .await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("repository_merged_fetch", result.as_ref().err());
    result
}

async fn repository_merged_fetch_body(
    ctx: &mut PullCtx<'_>,
    mut cores: Vec<RepositoryCore>,
    ci_permissions: CiPermissions,
    window: CiWindow,
) -> Result<GithubRepositoryMergedRead, GithubFailure> {
    let merged = merged_closing_reviews(
        cores
            .iter()
            .flat_map(|core| &core.issues)
            .filter_map(|issue| issue.closing_prs.as_ref()),
    )?;
    let permissions_stopped = matches!(&ci_permissions, CiPermissions::Unreadable { unreadable }
        if unreadable == "repository-budget-stopped");
    let mut summaries = Vec::with_capacity(cores.len());
    for core in &cores {
        summaries.push(read_repository_merged_pulls(ctx, &core.repository).await?);
    }
    let pulls = read_merged_pulls(ctx, &merged, REPOSITORY_MERGED_PULLS_BATCH).await?;
    let (mut subjects, mut ci) = closing_ci_subjects(&merged, &pulls, &window, &ci_permissions);
    newest_merged_first(&mut subjects);
    let mut prior = std::collections::HashMap::new();
    // Missing details are unavailable, including reverts; the core parser's empty list is provisional.
    if !permissions_stopped {
        if let Some(stop) = ctx.repository_stop() {
            for pr in &merged {
                if pr
                    .merged_at
                    .as_deref()
                    .is_some_and(|at| window.contains(at))
                    && ci_route(&ci_permissions, &pr.repository).is_some()
                    && lock_field(
                        ctx.repository_budget
                            .as_ref()
                            .expect("aggregate budget exists"),
                    )
                    .unfinished_details
                    .contains(&pr.id)
                {
                    prior.insert(pr.id.clone(), stop.ci_evidence());
                }
            }
        }
    }
    ci.extend(prior.clone());
    let members: Vec<_> = cores
        .iter()
        .zip(&summaries)
        .map(|(core, summary)| {
            repository_ci_member(
                &core.repository.id,
                &core.issues,
                matches!(
                    summary,
                    RepositoryMergedPulls::Unavailable { reason: "budget" }
                        | RepositoryMergedPulls::Read {
                            budget_stopped: true,
                            ..
                        }
                ),
                &window,
            )
        })
        .collect();
    let quality_limits = repository_quality_limits(ctx, &ci_permissions, &members);
    let mut repositories = Vec::with_capacity(cores.len());
    let mut updates = Vec::new();
    let mut updated = std::collections::HashSet::new();
    for (core, merged_pull_requests) in cores.iter_mut().zip(summaries) {
        for review in core
            .issues
            .iter_mut()
            .filter_map(|issue| issue.closing_prs.as_mut())
            .flat_map(|prs| &mut prs.reviews)
            .filter(|pr| pr.merged_at.is_some())
        {
            review.reverts = None;
        }
        apply_closing_evidence(
            core.issues
                .iter_mut()
                .filter_map(|issue| issue.closing_prs.as_mut()),
            &pulls,
            &ci,
        );
        let reviews = || {
            core.issues
                .iter()
                .filter_map(|issue| issue.closing_prs.as_ref())
                .flat_map(|prs| &prs.reviews)
        };
        updates.extend(
            reviews()
                .filter(|pr| updated.insert(pr.id.clone()))
                .map(|pr| ClosingEvidenceUpdate {
                    id: pr.id.clone(),
                    reverts: pr.reverts.clone(),
                    reverts_capped: pr.reverts_capped,
                    ci: pr.ci.clone(),
                }),
        );
        repositories.push(RepositoryMergedSummary {
            repository_id: core.repository.id.clone(),
            merged_pull_requests,
            ci_budget_reset: earliest_budget_reset(reviews().filter_map(|pr| pr.ci.as_ref())),
        });
    }
    ctx.guard()?;
    remember_repository_ci(ctx, subjects, ci_permissions, prior, members);
    Ok(GithubRepositoryMergedRead {
        repositories,
        quality_limits,
        updates,
    })
}

// ---- The repository CI read ----------------------------------------------------------------
//
// The merged read answers before any CI request, so the dashboard does not wait for them. It
// leaves what is owed here, and github_repository_ci_fetch reads it once the dashboard is up: the
// page never names what to read, so the read can only spend the credential on what this process
// already chose. It is one load with the reads before it, so a combined read's budget, with any
// stop already latched, moves here and carries on.

// Memory only, and no Debug like the session.
pub(super) struct RepositoryCiPending {
    epoch: u64,
    subjects: Vec<CiSubject>,
    permissions: CiPermissions,
    budget: Option<RepositoryBudget>,
    // The verdicts the repository read already gave its pull requests with no details to read.
    prior: std::collections::HashMap<String, CiEvidence>,
    members: Vec<RepositoryCiMember>,
}

struct RepositoryCiMember {
    repository_id: String,
    // Pull details cover every merge. Only those inside the window can incur a CI limit.
    merged: Vec<(String, String, bool)>,
    // The budget stopped this member's merged pull request summary.
    merged_stage: bool,
}

fn repository_ci_member(
    repository_id: &str,
    issues: &[GithubRepositoryIssue],
    merged_stage: bool,
    window: &CiWindow,
) -> RepositoryCiMember {
    RepositoryCiMember {
        repository_id: repository_id.to_string(),
        merged: issues
            .iter()
            .filter_map(|issue| issue.closing_prs.as_ref())
            .flat_map(|prs| &prs.reviews)
            .filter_map(|pr| {
                let eligible = window.contains(pr.merged_at.as_deref()?);
                Some((pr.id.clone(), pr.repository.clone(), eligible))
            })
            .collect(),
        merged_stage,
    }
}

// Each read replaces what the last one left, with nothing when nothing is owed. Only a read still
// current writes, under the lock a disconnect clears the slot under.
fn remember_repository_ci(
    ctx: &mut PullCtx<'_>,
    subjects: Vec<CiSubject>,
    permissions: CiPermissions,
    prior: std::collections::HashMap<String, CiEvidence>,
    members: Vec<RepositoryCiMember>,
) {
    let pending = (!subjects.is_empty()).then(|| RepositoryCiPending {
        epoch: ctx.epoch,
        subjects,
        permissions,
        budget: ctx
            .repository_budget
            .take()
            .map(|budget| budget.into_inner().unwrap_or_else(|e| e.into_inner())),
        prior,
        members,
    });
    let cell = lock_field(&ctx.state.cell);
    if pull_is_current(&cell, ctx.state, ctx.epoch, ctx.generation) {
        *lock_field(&ctx.state.repository_ci_pending) = pending;
    }
}

// What the CI read hands the page at the end. `updates` is complete, because a channel's delivery
// relative to this answer is not guaranteed. `qualityLimits` replaces what the repository read
// reported, and is empty for a single repository or when nothing stopped.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryCiRead {
    repositories: Vec<RepositoryCiReset>,
    quality_limits: Vec<RepositoryQualityLimit>,
    pub(super) updates: Vec<CiUpdate>,
    // For the log line only: never sent to the page.
    #[serde(skip)]
    pub(super) ci_cache: CiCacheNote,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RepositoryCiReset {
    repository_id: String,
    ci_budget_reset: Option<String>,
}

// The slot is taken before the pull takes the floor, so a refusal stamps no generation and
// supersedes no read in flight. A read that fails does not put it back: the page asks for a load.
// `lanes` pull requests are read at once. A request GitHub rate-limits is waited out through
// `clock`, with no lane sending meanwhile, and sent again.
pub(super) async fn repository_ci_fetch_impl<'w>(
    client: &'w reqwest::Client,
    api_base: &'w str,
    state: &'w GithubSession,
    ci_cache: Option<&Path>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
    clock: LimitClock<'_, 'w>,
    lanes: usize,
) -> Result<GithubRepositoryCiRead, GithubFailure> {
    let pending = {
        let cell = lock_field(&state.cell);
        let mut slot = lock_field(&state.repository_ci_pending);
        slot.take().filter(|pending| pending.epoch == cell.epoch)
    };
    let Some(mut pending) = pending else {
        return Err(GithubFailure::NothingPending);
    };
    let mut ctx = begin_pull(client, api_base, state, &|_| {}).await?;
    // A sign-in installed between the check and the pull: its credential is not the one the read
    // was owed under.
    if ctx.epoch != pending.epoch {
        return Err(GithubFailure::NothingPending);
    }
    ctx.repository_budget = pending.budget.take().map(Mutex::new);
    let gate = tokio::sync::RwLock::new(());
    let on_limit = OnRateLimit::WaitOut {
        clock,
        gate: &gate,
        lanes,
    };
    let outcome = repository_ci_fetch_body(&ctx, &pending, ci_cache, on_settled, on_limit).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("repository_ci_fetch", result.as_ref().err());
    result
}

async fn repository_ci_fetch_body<'w>(
    ctx: &PullCtx<'w>,
    pending: &RepositoryCiPending,
    ci_cache: Option<&Path>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
    on_limit: OnRateLimit<'_, 'w>,
) -> Result<GithubRepositoryCiRead, GithubFailure> {
    // A budget verdict travels only in the answer: the tile's note formats a member's reset, which
    // a batch cannot set. Once the budget is spent the rest settle with no request, so the answer
    // follows at once.
    let (mut ci, ci_cache_note, network_failed) = read_ci_saved(
        ctx,
        &pending.subjects,
        &pending.permissions,
        ci_cache,
        &|updates| {
            let batch: Vec<_> = updates
                .into_iter()
                .filter(|update| !matches!(update.ci, Some(CiEvidence::BudgetExhausted { .. })))
                .collect();
            if !batch.is_empty() {
                on_settled(batch);
            }
        },
        on_limit,
    )
    .await?;
    ctx.guard()?;
    // A lost connection fails the read, so the page keeps what it shows rather than saving unread
    // verdicts; like any failure it leaves nothing owed a retry.
    if network_failed {
        return Err(GithubFailure::NetworkError);
    }
    let repositories = pending
        .members
        .iter()
        .map(|member| RepositoryCiReset {
            repository_id: member.repository_id.clone(),
            ci_budget_reset: earliest_budget_reset(
                member
                    .merged
                    .iter()
                    .filter_map(|(id, _, _)| ci.get(id).or_else(|| pending.prior.get(id))),
            ),
        })
        .collect();
    let quality_limits = repository_quality_limits(ctx, &pending.permissions, &pending.members);
    let updates = pending
        .subjects
        .iter()
        .map(|pr| CiUpdate {
            id: pr.id.clone(),
            ci: ci.remove(&pr.id),
        })
        .collect();
    Ok(GithubRepositoryCiRead {
        repositories,
        quality_limits,
        updates,
        ci_cache: ci_cache_note,
    })
}

#[cfg(test)]
mod tests;
