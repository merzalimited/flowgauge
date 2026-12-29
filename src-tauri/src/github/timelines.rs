// The Project pull's timeline, closing pull request, review evidence, revert and merged-pull
// reads: an issue's Status moves and label events, the pull requests that closed it with the
// fixed review line kept from their bodies, and the merged ones' references and heads, read by
// node id after the items.

use std::sync::Arc;

use serde::Serialize;
use serde_json::{json, Value};

use super::project::{calendar_instant, classify_project_response};
use super::{
    admit_project_recovery, classify_query_errors, classify_status, debit_project_recovery,
    fatal_repository_error, github_instant, lock_field, parse_connection_page, parse_pull_head,
    post_github_query_response, post_project_query, project_budget_error, str_field, walk_mut,
    CiEvidence, GithubFailure, PullCtx, PullHead, UNREADABLE_MARK,
};

// An issue's Status moves and the times it was added to and removed from a Project (on every
// Project; the read keeps its own), asked for in one shape by the batched first read and by the
// continuation of a timeline that runs past a hundred events, each event by its own id so a page
// that repeats one is caught. No `actor` is asked for: no metric reads who moved a card.
macro_rules! timeline_items {
    ($after:literal) => {
        concat!(
            "timelineItems(first:100,",
            $after,
            "itemTypes:[PROJECT_V2_ITEM_STATUS_CHANGED_EVENT,ADDED_TO_PROJECT_V2_EVENT,REMOVED_FROM_PROJECT_V2_EVENT,LABELED_EVENT,UNLABELED_EVENT]){ \
              totalCount pageInfo{ hasNextPage endCursor } nodes{ __typename \
                ... on ProjectV2ItemStatusChangedEvent{ id createdAt previousStatus status wasAutomated project{ id } } \
                ... on AddedToProjectV2Event{ id createdAt project{ id } } \
                ... on RemovedFromProjectV2Event{ id createdAt project{ id } } \
                ... on LabeledEvent{ id createdAt label{ id name } } \
                ... on UnlabeledEvent{ id createdAt label{ id name } } } }"
        )
    };
}

// Up to TIMELINE_BATCH issues' first timeline pages, by the issues' own node ids. The timeline
// GitHub nests under a Project's items can come back shortened, its total shrunk to match, so
// nothing on that page tells the short answer from a whole one; read by id, it is whole.
const ISSUE_TIMELINES_QUERY: &str = concat!(
    "query($ids:[ID!]!){ nodes(ids:$ids){ __typename ... on Issue{ id ",
    timeline_items!(""),
    " } } }"
);
pub(super) const TIMELINE_BATCH: usize = 20;

pub(super) const ISSUE_TIMELINE_QUERY: &str = concat!(
    "query($id:ID!,$cursor:String){ node(id:$id){ ... on Issue{ ",
    timeline_items!("after:$cursor,"),
    " } } }"
);

const ISSUE_TIMELINE_EVENT_QUERY: &str = r"query($a:ID!,$a1:Int!){k1:node(id:$a){__typename ... on Issue{id timelineItems(first:1,skip:$a1,itemTypes:[PROJECT_V2_ITEM_STATUS_CHANGED_EVENT,ADDED_TO_PROJECT_V2_EVENT,REMOVED_FROM_PROJECT_V2_EVENT,LABELED_EVENT,UNLABELED_EVENT]){totalCount pageInfo{hasNextPage endCursor} nodes{...Rent18ProjectEvent}}}}rateLimit{cost}}
fragment Rent18ProjectEvent on Node{__typename ... on AddedToProjectV2Event{id createdAt project{id}} ... on RemovedFromProjectV2Event{id createdAt project{id}} ... on ProjectV2ItemStatusChangedEvent{id createdAt previousStatus status wasAutomated project{id}}}";

// How many closing pull requests the issue queries ask for per issue: `first:10` in the Project items
// query (project.rs) and the repository issues query (repository.rs). They are not paged: an issue closed
// by more than this many is flagged as checked against the first ten.
pub(super) const CLOSING_PRS_READ: u64 = 10;

// Each merged closing pull request, by its own node id, the batch its load sets at a time: the pull
// requests that reference it, and its head as the CI evidence needs it. Its own title and a
// source's title and body are read only to decide whether the source reverts it, and go no
// further.
// The first fifty references are read; a list with a further page is counted as capped, never
// walked. Twenty draft events are read, and a further page leaves the CI evidence capped; the
// force pushes are counted, never read.
const MERGED_PULLS_QUERY: &str = "query($ids:[ID!]!){ nodes(ids:$ids){ ... on PullRequest{ id \
  crossRefs: timelineItems(first:50, itemTypes:[CROSS_REFERENCED_EVENT]){ pageInfo{ hasNextPage } nodes{ \
    ... on CrossReferencedEvent{ source{ ... on PullRequest{ id number repository{ nameWithOwner } mergedAt title body } } } } } \
  title headRefOid headRefName createdAt headRepository{ nameWithOwner } \
  draftEvents: timelineItems(first:20, itemTypes:[READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT]){ \
    pageInfo{ hasNextPage } nodes{ __typename ... on ReadyForReviewEvent{ createdAt } ... on ConvertToDraftEvent{ createdAt } } } \
  forcePushes: timelineItems(first:1, itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){ totalCount } } } }";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosingPrs {
    // The earliest merge among the pull requests read; None when none of them merged.
    pub(super) merged_at: Option<String>,
    // More closed the issue than the query reads, so the date is the earliest of the first ten.
    pub(super) capped: bool,
    pub(super) reviews: Vec<ClosingPrReview>,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClosingPrReview {
    pub(super) id: String,
    pub(super) number: u64,
    pub(super) repository: String,
    pub(super) merged_at: Option<String>,
    pub(super) review: ReviewEvidence,
    // The merged pull requests that revert this one, each once; None when its references were
    // unreadable or the aggregate could not read its details. An unmerged one has nothing to revert.
    pub(super) reverts: Option<Vec<RevertRecord>>,
    // The references ran past the fifty read, so `reverts` may be short; false for an unmerged one.
    pub(super) reverts_capped: bool,
    // What its checks said before it merged; None when it never merged or its account's
    // installation withholds the Checks or the Commit statuses read (or the installations could
    // not be read), or when its optional pull details were unreadable.
    pub(super) ci: Option<CiEvidence>,
}

// A merged pull request that reverts a closing pull request, and when it merged: a revert counts
// in the window of its own merge. Its title and body decided that and go no further.
#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RevertRecord {
    pub(super) id: String,
    number: u64,
    repository: String,
    merged_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReviewEvidence {
    Recorded { rounds: u64 },
    Line { rounds: u64 },
    Missing,
    Invalid,
}

// Only the fixed review line is retained. Pull request bodies are discarded here in Rust.
fn parse_review_line(body: &str) -> ReviewEvidence {
    let mut in_comment = false;
    let mut fence: Option<(char, usize)> = None;
    let mut valid: Option<ReviewEvidence> = None;
    let mut malformed = false;
    for raw in body.lines() {
        if let Some((c, count)) = fence {
            let indent = raw.bytes().take_while(|b| *b == b' ').count();
            if indent <= 3 {
                let trimmed = &raw[indent..];
                let suffix = trimmed.trim_start_matches(c);
                if trimmed.len() - suffix.len() >= count
                    && suffix.bytes().all(|b| b == b' ' || b == b'\t')
                {
                    fence = None;
                }
            }
            continue;
        }
        let mut visible = String::new();
        let mut rest = raw;
        while !rest.is_empty() {
            if in_comment {
                if let Some(end) = rest.find("-->") {
                    rest = &rest[end + 3..];
                    in_comment = false;
                } else {
                    break;
                }
            } else if let Some(start) = rest.find("<!--") {
                visible.push_str(&rest[..start]);
                rest = &rest[start + 4..];
                in_comment = true;
            } else {
                visible.push_str(rest);
                break;
            }
        }
        let line = visible.trim_end();
        let indent = line.bytes().take_while(|b| *b == b' ').count();
        let trimmed = &line[indent..];
        let marker = trimmed.chars().next().filter(|c| *c == '`' || *c == '~');
        let marker_len = marker.map_or(0, |c| trimmed.chars().take_while(|x| *x == c).count());
        if let Some(c) = marker.filter(|_| indent <= 3 && marker_len >= 3) {
            fence = Some((c, marker_len));
            continue;
        }
        if let Some(fields) = line.strip_prefix("Review:") {
            if raw.contains("<!--") || raw.contains("-->") {
                malformed = true;
            } else if let Some(evidence) = parse_review_fields(fields) {
                if valid.replace(evidence).is_some() {
                    return ReviewEvidence::Invalid;
                }
            } else {
                malformed = true;
            }
        }
    }
    if let Some(evidence) = valid {
        evidence
    } else if malformed {
        ReviewEvidence::Invalid
    } else {
        ReviewEvidence::Missing
    }
}

// One `name=<digits>` field: digits only, no leading zero, a safe integer.
fn review_count(part: &str, name: &str) -> Option<u64> {
    const MAX_SAFE: u64 = 9_007_199_254_740_991;
    let digits = part.strip_prefix(name)?.strip_prefix('=')?;
    if digits.is_empty()
        || (digits.len() > 1 && digits.starts_with('0'))
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    digits.parse::<u64>().ok().filter(|n| *n <= MAX_SAFE)
}

fn parse_review_fields(fields: &str) -> Option<ReviewEvidence> {
    let parts: Vec<&str> = fields.strip_prefix(' ')?.split(' ').collect();
    if let [only] = parts[..] {
        return review_count(only, "rounds").map(|rounds| ReviewEvidence::Line { rounds });
    }
    // A six-field line is written where the external review add-on is off: its add-on counts
    // stay 0, as for a pull request that review never read, and 0 passes every add-on check.
    if !matches!(parts.len(), 6 | 9)
        || !["document", "code", "sign-off"].contains(&parts[0].strip_prefix("tier=")?)
    {
        return None;
    }
    let names = [
        "rounds",
        "raised",
        "fixed",
        "dismissed",
        "deferred",
        "greptile_rounds",
        "greptile_raised",
        "greptile_true",
    ];
    let mut numbers = [0_u64; 8];
    for ((number, name), part) in numbers.iter_mut().zip(names).zip(&parts[1..]) {
        *number = review_count(part, name)?;
    }
    let [rounds, raised, fixed, dismissed, deferred, greptile_rounds, greptile_raised, greptile_true] =
        numbers;
    (rounds >= 1
        && fixed.checked_add(dismissed)?.checked_add(deferred)? == raised
        && greptile_rounds <= rounds
        && greptile_raised <= raised
        && greptile_true <= greptile_raised
        && greptile_true <= fixed.checked_add(deferred)?
        && greptile_raised.checked_sub(greptile_true)? <= dismissed
        && (greptile_rounds > 0 || greptile_raised == 0))
        .then_some(ReviewEvidence::Recorded { rounds })
}

// A pull request's identity and merge instant, as the closing-pull-request and cross-reference
// reads both receive them: an id, a positive safe-integer number, a repository name, and a merge
// instant or null.
fn pull_request_fields(pr: &Value) -> Result<(&str, u64, &str, Option<&str>), GithubFailure> {
    let id = str_field(pr, "id")
        .filter(|id| !id.trim().is_empty())
        .ok_or(GithubFailure::BadPage)?;
    let number = pr
        .get("number")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0 && *n <= 9_007_199_254_740_991)
        .ok_or(GithubFailure::BadPage)?;
    let repository = str_field(&pr["repository"], "nameWithOwner")
        .filter(|name| !name.trim().is_empty())
        .ok_or(GithubFailure::BadPage)?;
    let merged_at = match pr.get("mergedAt").ok_or(GithubFailure::BadPage)? {
        Value::Null => None,
        at => Some(github_instant(at).ok_or(GithubFailure::BadPage)?),
    };
    Ok((id, number, repository, merged_at))
}

// The first ten closing references retain typed evidence and the pre-existing earliest date.
pub(super) fn parse_closing_prs(connection: &Value) -> Result<Option<ClosingPrs>, GithubFailure> {
    if connection.as_str() == Some(UNREADABLE_MARK) {
        return Ok(None);
    }
    let total = connection
        .get("totalCount")
        .and_then(Value::as_u64)
        .ok_or(GithubFailure::BadPage)?;
    let nodes = connection
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or(GithubFailure::BadPage)?;
    let counted = total.min(CLOSING_PRS_READ) as usize;
    if nodes.len() > counted {
        return Err(GithubFailure::BadPage);
    }
    let mut earliest: Option<&str> = None;
    let mut reviews = Vec::with_capacity(nodes.len());
    let mut ids = std::collections::HashSet::new();
    let mut names = std::collections::HashSet::new();
    for pr in nodes.iter().filter(|pr| !pr.is_null()) {
        let (id, number, repository, merged_at) = pull_request_fields(pr)?;
        if !ids.insert(id) || !names.insert((repository, number)) {
            return Err(GithubFailure::BadPage);
        }
        if let Some(at) = merged_at {
            if earliest.is_none_or(|e| at < e) {
                earliest = Some(at);
            }
        }
        let body = str_field(pr, "body").ok_or(GithubFailure::BadPage)?;
        reviews.push(ClosingPrReview {
            id: id.to_string(),
            number,
            repository: repository.to_string(),
            merged_at: merged_at.map(str::to_string),
            review: parse_review_line(body),
            // A merged one's are read after the items, by `read_merged_pulls` and `read_ci`.
            reverts: Some(Vec::new()),
            reverts_capped: false,
            ci: None,
        });
    }
    // GitHub counts a pull request in a repository this sign-in cannot read and hides it with
    // no error. Part of the list cannot give the earliest merge date, so none of it is returned.
    if reviews.len() < counted {
        return Ok(None);
    }
    Ok(Some(ClosingPrs {
        merged_at: earliest.map(str::to_string),
        capped: total > CLOSING_PRS_READ,
        reviews,
    }))
}

// The first timeline page of each issue named, keyed by its id and left for `read_issue` to walk.
// The answer must name exactly the issues asked for, in the order asked: a short, long, null,
// reordered or other-typed answer would leave a card without its history or pin another card's
// to it, so it is a failed read.
pub(super) async fn read_timelines(
    ctx: &PullCtx<'_>,
    ids: &[String],
) -> Result<std::collections::HashMap<String, Value>, GithubFailure> {
    if ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let (data, _) =
        read_timeline_page(ctx, ISSUE_TIMELINES_QUERY, &json!({ "ids": ids }), 0, None).await?;
    let nodes = data
        .get("nodes")
        .and_then(Value::as_array)
        .filter(|nodes| nodes.len() == ids.len())
        .ok_or(GithubFailure::BadPage)?;
    let mut timelines = std::collections::HashMap::with_capacity(ids.len());
    for (id, node) in ids.iter().zip(nodes) {
        let timeline = &node["timelineItems"];
        if str_field(node, "id") != Some(id.as_str())
            || !timeline.is_object()
            || str_field(node, "__typename") != Some("Issue")
        {
            return Err(GithubFailure::BadPage);
        }
        timelines.insert(id.clone(), timeline.clone());
    }
    Ok(timelines)
}

// Only timeline pages can recover collapsed Project refusals. Ordinary, fully attributed
// responses still use the shared classifier without spending another request.
pub(super) async fn read_timeline_page(
    ctx: &PullCtx<'_>,
    query: &str,
    vars: &Value,
    offset: u64,
    expected_total: Option<u64>,
) -> Result<(Value, reqwest::header::HeaderMap), GithubFailure> {
    let (status, headers, body) = post_github_query_response(ctx, query, vars).await?;
    classify_timeline_transport(status, &headers, &body)?;
    let ancestor_error = |fallback: GithubFailure| {
        classify_project_response(status, &headers, &body)
            .err()
            .unwrap_or(fallback)
    };
    let mut data = body
        .get("data")
        .filter(|d| d.is_object())
        .ok_or_else(|| ancestor_error(GithubFailure::BadJson))?
        .clone();
    let pages = if query == ISSUE_TIMELINES_QUERY {
        let ids = vars["ids"].as_array().ok_or(GithubFailure::BadPage)?;
        let nodes = data["nodes"]
            .as_array()
            .ok_or_else(|| ancestor_error(GithubFailure::BadPage))?;
        if nodes.len() != ids.len() {
            return Err(GithubFailure::BadPage);
        }
        let mut pages = Vec::with_capacity(ids.len());
        for (index, (id, node)) in ids.iter().zip(nodes).enumerate() {
            let id = id.as_str().ok_or(GithubFailure::BadPage)?;
            if !node.is_object() {
                return Err(ancestor_error(GithubFailure::BadPage));
            }
            if str_field(node, "id") != Some(id) || str_field(node, "__typename") != Some("Issue") {
                return Err(GithubFailure::BadPage);
            }
            pages.push((
                id.to_string(),
                vec![json!("nodes"), json!(index), json!("timelineItems")],
            ));
        }
        pages
    } else {
        vec![(
            str_field(vars, "id")
                .ok_or(GithubFailure::BadPage)?
                .to_string(),
            vec![json!("node"), json!("timelineItems")],
        )]
    };
    let mut candidates = Vec::new();
    for (issue, path) in pages {
        let timeline = walk_mut(&mut data, &path)
            .filter(|timeline| timeline.is_object())
            .ok_or_else(|| ancestor_error(GithubFailure::BadPage))?;
        let page = parse_connection_page(timeline)?;
        if page.total > i32::MAX as u64 {
            return Err(GithubFailure::BadPage);
        }
        if expected_total.is_some_and(|total| total != page.total) {
            return Err(GithubFailure::InconsistentInventory);
        }
        if offset > page.total
            || page.nodes.len() as u64 > page.total - offset
            || (page.next_cursor.is_some() && page.nodes.is_empty())
        {
            return Err(GithubFailure::BadPage);
        }
        let mut identities = std::collections::HashSet::new();
        for (index, event) in page.nodes.iter().enumerate() {
            let id = str_field(event, "id").ok_or(GithubFailure::InconsistentInventory)?;
            if !identities.insert(id) {
                return Err(GithubFailure::InconsistentInventory);
            }
            match str_field(event, "__typename") {
                Some("LabeledEvent" | "UnlabeledEvent") => continue,
                Some(
                    "ProjectV2ItemStatusChangedEvent"
                    | "AddedToProjectV2Event"
                    | "RemovedFromProjectV2Event",
                ) => {}
                _ => return Err(GithubFailure::BadPage),
            }
            let project = event.get("project").ok_or(GithubFailure::BadPage)?;
            if project.is_null() {
                let mut leaf = path.clone();
                leaf.extend([json!("nodes"), json!(index), json!("project")]);
                candidates.push((
                    issue.clone(),
                    offset + index as u64,
                    page.total,
                    leaf,
                    event.clone(),
                ));
            } else if str_field(project, "id").is_none() {
                return Err(GithubFailure::BadPage);
            }
        }
    }
    let errors = match body.get("errors") {
        Some(errors) => errors.as_array().ok_or(GithubFailure::BadJson)?.as_slice(),
        None => &[],
    };
    let mut paths = std::collections::HashSet::new();
    let mut repeated = false;
    for error in errors {
        let path = error.get("path").and_then(Value::as_array);
        if str_field(error, "type") != Some("FORBIDDEN")
            || !candidates
                .iter()
                .any(|(_, _, _, leaf, _)| Some(leaf) == path)
        {
            return Err(classify_query_errors(errors, &headers));
        }
        repeated |= !paths.insert(path.expect("matched candidate").clone());
    }
    if !errors.is_empty() && (repeated || paths.len() < candidates.len()) {
        let created_at = {
            let budget = lock_field(
                ctx.project_recovery
                    .as_ref()
                    .ok_or(GithubFailure::BadPage)?,
            );
            budget.project_created_at.clone()
        };
        // No event recorded before this Project was created can name it, so it is kept as another Project's,
        // as an unreadable one is, without a request.
        let mut recovered = Vec::new();
        for (issue, absolute, total, path, original) in candidates {
            let before = calendar_instant(&original["createdAt"]).ok_or(GithubFailure::BadPage)?
                < created_at.as_str();
            if before {
                *walk_mut(&mut data, &path).ok_or(GithubFailure::BadPage)? = json!(UNREADABLE_MARK);
            } else {
                recovered.push((issue, absolute, total, path, original));
            }
        }
        if !recovered.is_empty() {
            admit_project_recovery(ctx, &headers, recovered.len() as u64)?;
        }
        for (issue, absolute, total, path, original) in recovered {
            ctx.guard()?;
            {
                let budget = lock_field(
                    ctx.project_recovery
                        .as_ref()
                        .ok_or(GithubFailure::BadPage)?,
                );
                let latest = budget.latest.as_ref().ok_or(GithubFailure::BadPage)?;
                if budget.spent >= budget.allowance || latest.remaining <= budget.baseline {
                    return Err(project_budget_error(Some(latest.reset)));
                }
            }
            let skip = i32::try_from(absolute).map_err(|_| GithubFailure::BadPage)?;
            let (status, recovery_headers, reply) = post_github_query_response(
                ctx,
                ISSUE_TIMELINE_EVENT_QUERY,
                &json!({"a":issue,"a1":skip}),
            )
            .await?;
            classify_timeline_transport(status, &recovery_headers, &reply)?;
            let node = &reply["data"]["k1"];
            if !node.is_object() || !node["timelineItems"].is_object() {
                return Err(classify_project_response(status, &recovery_headers, &reply)
                    .err()
                    .unwrap_or(GithubFailure::BadPage));
            }
            debit_project_recovery(ctx, &recovery_headers, &reply)?;
            if str_field(node, "id") != Some(issue.as_str())
                || str_field(node, "__typename") != Some("Issue")
            {
                return Err(GithubFailure::BadPage);
            }
            let page = parse_connection_page(&node["timelineItems"])?;
            if page.total > i32::MAX as u64 {
                return Err(GithubFailure::BadPage);
            }
            if page.total != total {
                return Err(GithubFailure::InconsistentInventory);
            }
            if page.nodes.len() != 1 || page.next_cursor.is_some() != (absolute + 1 < total) {
                return Err(GithubFailure::BadPage);
            }
            let event = &page.nodes[0];
            let mut fields = vec!["id", "__typename", "createdAt"];
            if str_field(&original, "__typename") == Some("ProjectV2ItemStatusChangedEvent") {
                fields.extend(["previousStatus", "status", "wasAutomated"]);
            }
            if fields
                .iter()
                .any(|key| original.get(*key).is_none() || original.get(*key) != event.get(*key))
            {
                return Err(GithubFailure::BadPage);
            }
            let errors = match reply.get("errors") {
                Some(errors) => errors.as_array().ok_or(GithubFailure::BadJson)?.as_slice(),
                None => &[],
            };
            let project = event.get("project").ok_or(GithubFailure::BadPage)?;
            let replacement = if project.is_null() {
                if errors.len() != 1
                    || str_field(&errors[0], "type") != Some("FORBIDDEN")
                    || errors[0]["path"] != json!(["k1", "timelineItems", "nodes", 0, "project"])
                {
                    return Err(GithubFailure::BadPage);
                }
                json!(UNREADABLE_MARK)
            } else {
                if !errors.is_empty()
                    || str_field(project, "id")
                        .filter(|id| !id.trim().is_empty())
                        .is_none()
                {
                    return Err(GithubFailure::BadPage);
                }
                project.clone()
            };
            *walk_mut(&mut data, &path).ok_or(GithubFailure::BadPage)? = replacement;
        }
        Ok((data, headers))
    } else {
        if !candidates.is_empty() && paths.len() != candidates.len() {
            return Err(GithubFailure::BadPage);
        }
        Ok((classify_project_response(status, &headers, &body)?, headers))
    }
}

fn classify_timeline_transport(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &Value,
) -> Result<(), GithubFailure> {
    classify_status(status, headers)?;
    if let Some(errors) = body.get("errors") {
        let errors = errors.as_array().ok_or(GithubFailure::BadJson)?;
        if errors
            .iter()
            .any(|error| str_field(error, "type") != Some("FORBIDDEN"))
        {
            return Err(classify_query_errors(errors, headers));
        }
    }
    Ok(())
}

// Whether a pull request that references another names it as the change it reverts. GitHub's
// revert button titles a revert `Revert "<title>"` and writes `Reverts <owner>/<repo>#<n>` as its
// body; `git revert` of a squash merge titles it `Revert "<title> (#<n>)"`. A `Reverts` line
// naming the target reverts it; a title that is exactly either form of the target's own title
// does too, from the target's own repository only, unless a `Reverts` line names another pull
// request. `#<n>` alone names a pull request in the reverting one's own repository, and
// repository names compare case-insensitively, as GitHub treats them.
fn names_revert_of(
    source_repository: &str,
    title: &str,
    body: &str,
    repository: &str,
    number: u64,
    target_title: &str,
) -> bool {
    let repository_shaped = |name: &str| {
        !name.contains(char::is_whitespace)
            && name.split_once('/').is_some_and(|(owner, repo)| {
                !owner.is_empty() && !repo.is_empty() && !repo.contains('/')
            })
    };
    let mut names_another = false;
    for line in body.lines() {
        let Some((named_repository, named_number)) = line
            .trim()
            .strip_prefix("Reverts ")
            .and_then(|reference| reference.rsplit_once('#'))
        else {
            continue;
        };
        let named_repository = match named_repository {
            "" => source_repository,
            name if repository_shaped(name) => name,
            _ => continue,
        };
        if named_number.is_empty() || !named_number.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if named_repository.eq_ignore_ascii_case(repository) && named_number.parse() == Ok(number) {
            return true;
        }
        names_another = true;
    }
    let names_target = title
        .strip_prefix("Revert \"")
        .and_then(|rest| rest.strip_suffix('"'))
        .and_then(|named| named.strip_prefix(target_title))
        .is_some_and(|suffix| suffix.is_empty() || suffix == format!(" (#{number})"));
    names_target && !names_another && source_repository.eq_ignore_ascii_case(repository)
}

// What one merged closing pull request's references said.
pub(super) struct RevertRefs {
    // The merged pull requests among them that revert it, each once, or None when GitHub refused
    // one of them.
    pub(super) reverts: Option<Vec<RevertRecord>>,
    // The list ran past the fifty read.
    pub(super) capped: bool,
}

// Every source is checked whole before its title and body decide anything, and both are dropped
// here. An issue source matches no field the query asks for and arrives as an empty object.
fn parse_revert_refs(
    repository: &str,
    number: u64,
    target_title: &str,
    refs: &Value,
) -> Result<RevertRefs, GithubFailure> {
    let capped = refs["pageInfo"]
        .get("hasNextPage")
        .and_then(Value::as_bool)
        .ok_or(GithubFailure::BadPage)?;
    let nodes = refs
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or(GithubFailure::BadPage)?;
    let mut reverts: Vec<RevertRecord> = Vec::new();
    let mut unreadable = false;
    for node in nodes {
        let source = node.get("source").ok_or(GithubFailure::BadPage)?;
        if source.as_str() == Some(UNREADABLE_MARK) {
            unreadable = true;
            continue;
        }
        if source.as_object().ok_or(GithubFailure::BadPage)?.is_empty() {
            continue;
        }
        let (id, source_number, source_repository, merged_at) = pull_request_fields(source)?;
        let title = str_field(source, "title").ok_or(GithubFailure::BadPage)?;
        let body = str_field(source, "body").ok_or(GithubFailure::BadPage)?;
        let Some(merged_at) = merged_at else {
            continue;
        };
        if names_revert_of(
            source_repository,
            title,
            body,
            repository,
            number,
            target_title,
        ) && !reverts.iter().any(|r| r.id == id)
        {
            reverts.push(RevertRecord {
                id: id.to_string(),
                number: source_number,
                repository: source_repository.to_string(),
                merged_at: merged_at.to_string(),
            });
        }
    }
    Ok(RevertRefs {
        reverts: (!unreadable).then_some(reverts),
        capped,
    })
}

// What the batch said about one merged closing pull request: its references, and its head or why
// its CI evidence stops here. The head is shared with the pending set when a spent budget leaves
// the pull request owed.
pub(super) struct MergedPull {
    pub(super) refs: RevertRefs,
    pub(super) head: Result<Arc<PullHead>, CiEvidence>,
}

// Each merged closing pull request named, keyed by its id. Like `read_timelines`, an answer must
// name exactly the pull requests asked for, in the order asked, or it is a failed read.
pub(super) async fn read_merged_pulls(
    ctx: &PullCtx<'_>,
    merged: &[&ClosingPrReview],
    batch: usize,
) -> Result<std::collections::HashMap<String, MergedPull>, GithubFailure> {
    let mut pulls = std::collections::HashMap::with_capacity(merged.len());
    for chunk in merged.chunks(batch) {
        let ids: Vec<&str> = chunk.iter().map(|pr| pr.id.as_str()).collect();
        let outcome = async {
            let (data, _) =
                post_project_query(ctx, MERGED_PULLS_QUERY, &json!({ "ids": ids })).await?;
            parse_merged_pull_batch(chunk, &data)
        }
        .await;
        match outcome {
            Ok(batch) => pulls.extend(batch),
            Err(failure) if ctx.repository_budget.is_some() && !fatal_repository_error(failure) => {
                if ctx.repository_stop().is_some() {
                    let mut budget = lock_field(
                        ctx.repository_budget
                            .as_ref()
                            .expect("aggregate budget exists"),
                    );
                    budget
                        .unfinished_details
                        .extend(ids.into_iter().map(str::to_string));
                }
            }
            Err(failure) => return Err(failure),
        }
    }
    Ok(pulls)
}

fn parse_merged_pull_batch(
    chunk: &[&ClosingPrReview],
    data: &Value,
) -> Result<std::collections::HashMap<String, MergedPull>, GithubFailure> {
    let nodes = data
        .get("nodes")
        .and_then(Value::as_array)
        .filter(|nodes| nodes.len() == chunk.len())
        .ok_or(GithubFailure::BadPage)?;
    let mut pulls = std::collections::HashMap::with_capacity(chunk.len());
    for (pr, node) in chunk.iter().zip(nodes) {
        if str_field(node, "id") != Some(pr.id.as_str()) {
            return Err(GithubFailure::BadPage);
        }
        let title = str_field(node, "title").ok_or(GithubFailure::BadPage)?;
        pulls.insert(
            pr.id.clone(),
            MergedPull {
                refs: parse_revert_refs(&pr.repository, pr.number, title, &node["crossRefs"])?,
                head: parse_pull_head(node).map(Arc::new),
            },
        );
    }
    Ok(pulls)
}

// A pull request linked to several issues is read once; all copies must agree.
pub(super) fn merged_closing_reviews<'a>(
    inventories: impl IntoIterator<Item = &'a ClosingPrs>,
) -> Result<Vec<&'a ClosingPrReview>, GithubFailure> {
    let mut references = std::collections::HashMap::new();
    let mut reference_names = std::collections::HashMap::new();
    let mut merged = Vec::new();
    for review in inventories.into_iter().flat_map(|prs| &prs.reviews) {
        if let Some(previous) = references.insert(&review.id, review) {
            if previous != review {
                return Err(GithubFailure::BadPage);
            }
        } else if review.merged_at.is_some() {
            merged.push(review);
        }
        if let Some(previous_id) =
            reference_names.insert((&review.repository, review.number), &review.id)
        {
            if previous_id != &review.id {
                return Err(GithubFailure::BadPage);
            }
        }
    }
    Ok(merged)
}

pub(super) fn apply_closing_evidence<'a>(
    inventories: impl IntoIterator<Item = &'a mut ClosingPrs>,
    pulls: &std::collections::HashMap<String, MergedPull>,
    ci: &std::collections::HashMap<String, CiEvidence>,
) {
    for review in inventories.into_iter().flat_map(|prs| &mut prs.reviews) {
        if let Some(pull) = pulls.get(&review.id) {
            review.reverts = pull.refs.reverts.clone();
            review.reverts_capped = pull.refs.capped;
        }
        review.ci = ci.get(&review.id).cloned();
    }
}

#[cfg(test)]
mod tests;
