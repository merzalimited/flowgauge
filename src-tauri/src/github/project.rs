// The Project pull: one organisation Project read whole, its fields, items and Status history,
// each connection on its own cursor, or refused with nothing kept; then, in two further stages,
// the merged closing pull requests' reverts and their CI.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{json, Value};

use crate::http::{parse_numeric_header, unique_header_value};
use crate::sync::lock_field;

use super::repository::{serialize_stage_one_closing_prs, ClosingEvidenceUpdate};
use super::{
    apply_closing_evidence, begin_pull, ci_route, classify_query_errors, classify_status,
    closing_ci_subjects, collect_connection, earliest_budget_reset, github_instant, mark_tolerated,
    merged_closing_reviews, node_id, parse_closing_prs, post_project_query, project_budget_error,
    pull_is_current, read_ci_permissions, read_ci_saved, read_merged_pulls, read_timelines,
    remember_ci_pending, settle_project_fetch, str_field, u64_field, valid_login, CiCacheNote,
    CiEvidence, CiPermissions, CiRoute, CiSubject, CiUpdate, ClosingPrs, ConnectionRead,
    GithubFailure, GithubSession, Identity, OnRateLimit, ProjectRecoveryBudget, PullCtx,
    RepositoryConnectionIdentity, CLOSING_PRS_KEY, DETAIL_PROGRESS_STEP, ISSUE_TIMELINE_QUERY,
    LOGIN_BASE, TIMELINE_BATCH, UNREADABLE_MARK,
};

// The Project's own identity, read on its own so that a Project this installation cannot see is
// ONE refusal carrying its remedy, and every connection below is a plain cursor loop over a
// Project already known to be readable. It also carries what the budget check needs: the points
// left this hour, how many items the read will walk, and when the Project was created, since no
// event recorded before then can name it.
const PROJECT_IDENTITY_QUERY: &str = "query($org:String!,$number:Int!){ rateLimit{ remaining } \
  organization(login:$org){ projectV2(number:$number){ id number title createdAt \
    items(first:1,archivedStates:[ARCHIVED,NOT_ARCHIVED]){ totalCount } } } }";

// The Project's fields, with the options of a single-select one.
const PROJECT_FIELDS_QUERY: &str = "query($org:String!,$number:Int!,$cursor:String){ \
  organization(login:$org){ projectV2(number:$number){ \
    fields(first:100,after:$cursor){ totalCount pageInfo{ hasNextPage endCursor } nodes{ __typename \
      ... on ProjectV2FieldCommon{ id name dataType } \
      ... on ProjectV2SingleSelectField{ options{ id name } } } } } } }";

// The field values selection shared by inventory, first-page batches and continuations.
// A value is identified by its field's id: an item holds one value per field, and 7
// of the 13 union members have no id of their own. Every member below is asked for its field; a
// member added after this query arrives as its typename alone.
macro_rules! field_value_nodes {
    () => {
        "nodes{ __typename \
          ... on ProjectV2ItemFieldValueCommon{ field{ ...fieldId } } \
          ... on ProjectV2ItemFieldSingleSelectValue{ name } \
          ... on ProjectV2ItemFieldLabelValue{ field{ ...fieldId } } \
          ... on ProjectV2ItemFieldMilestoneValue{ field{ ...fieldId } } \
          ... on ProjectV2ItemFieldPullRequestValue{ field{ ...fieldId } } \
          ... on ProjectV2ItemFieldRepositoryValue{ field{ ...fieldId } } \
          ... on ProjectV2ItemFieldReviewerValue{ field{ ...fieldId } } \
          ... on ProjectV2ItemFieldUserValue{ field{ ...fieldId } } \
          ... on ProjectV2ItemIssueFieldValue{ field{ ...fieldId } } }"
    };
}

// The union's current members, every one with a non-null `field`.
const FIELD_VALUE_MEMBERS: &[&str] = &[
    "ProjectV2ItemFieldDateValue",
    "ProjectV2ItemFieldIterationValue",
    "ProjectV2ItemFieldLabelValue",
    "ProjectV2ItemFieldMilestoneValue",
    "ProjectV2ItemFieldMultiSelectValue",
    "ProjectV2ItemFieldNumberValue",
    "ProjectV2ItemFieldPullRequestValue",
    "ProjectV2ItemFieldRepositoryValue",
    "ProjectV2ItemFieldReviewerValue",
    "ProjectV2ItemFieldSingleSelectValue",
    "ProjectV2ItemFieldTextValue",
    "ProjectV2ItemFieldUserValue",
    "ProjectV2ItemIssueFieldValue",
];

macro_rules! field_id_fragment {
    () => {
        " fragment fieldId on ProjectV2FieldConfiguration{ ... on ProjectV2FieldCommon{ id } }"
    };
}

// Every item the Project holds. Both archived states are named explicitly: the default is the
// live board alone, and a Project that auto-archives its finished work would then deliver an
// inventory missing most of its own history. Each issue brings its sub-issue count and the merge
// dates of the pull requests that closed it; its Status timeline is read by the issue's own id below.
// A pull request brings only the repository it lives in.
macro_rules! project_items_query {
    ($variables:literal, $values:expr) => {
        concat!(
            "query($org:String!,$number:Int!,$cursor:String",
            $variables,
            "){ \
  organization(login:$org){ projectV2(number:$number){ \
    items(first:100,after:$cursor,archivedStates:[ARCHIVED,NOT_ARCHIVED]){ \
      totalCount pageInfo{ hasNextPage endCursor } nodes{ id type isArchived createdAt ",
            $values,
            "content{ __typename ... on Issue{ id number title createdAt closedAt updatedAt state stateReason \
          repository{ id nameWithOwner } parent{ number repository{ nameWithOwner } } issueType{ name } subIssuesSummary{ total } \
          labels(first:100){ totalCount pageInfo{ hasNextPage endCursor } nodes{ id name } } \
          closedByPullRequestsReferences(first:10,includeClosedPrs:true){ totalCount nodes{ id number repository{ nameWithOwner } mergedAt body } } } \
          ... on PullRequest{ repository{ id nameWithOwner } } } } } } } }",
            field_id_fragment!()
        )
    };
}

const PROJECT_ITEMS_QUERY: &str = project_items_query!(
    "",
    concat!(
        "fieldValues(first:100){ totalCount pageInfo{ hasNextPage endCursor } ",
        field_value_nodes!(),
        " } "
    )
);

const PROJECT_ITEMS_BY_STATUS_QUERY: &str = project_items_query!(
    ",$statusName:String!",
    "fieldValueByName(name:$statusName){ __typename \
      ... on ProjectV2ItemFieldSingleSelectValue{ field{ ...fieldId } name } } "
);

const ITEM_FIELD_VALUES_FIRST_PAGES_QUERY: &str = concat!(
    "query($ids:[ID!]!){ nodes(ids:$ids){ id __typename \
  ... on ProjectV2Item{ fieldValues(first:100){ totalCount pageInfo{ hasNextPage endCursor } ",
    field_value_nodes!(),
    " } } } }",
    field_id_fragment!()
);

// Field values and issue labels continue by their own item and issue IDs.
const ITEM_FIELD_VALUES_QUERY: &str = concat!(
    "query($id:ID!,$cursor:String){ node(id:$id){ \
  ... on ProjectV2Item{ fieldValues(first:100,after:$cursor){ \
    totalCount pageInfo{ hasNextPage endCursor } ",
    field_value_nodes!(),
    " } } } }",
    field_id_fragment!()
);

const ISSUE_LABELS_QUERY: &str = "query($id:ID!,$cursor:String){ node(id:$id){ \
  ... on Issue{ labels(first:100,after:$cursor){ \
    totalCount pageInfo{ hasNextPage endCursor } nodes{ id name } } } } }";

fn field_id(node: &Value) -> Identity<'_> {
    match str_field(node, "__typename") {
        Some(member) if FIELD_VALUE_MEMBERS.contains(&member) => {
            str_field(&node["field"], "id").map_or(Identity::Missing, Identity::Known)
        }
        Some(_) => Identity::Unasked,
        None => Identity::Missing,
    }
}

const PROJECT_FIELDS: ConnectionRead = ConnectionRead {
    query: PROJECT_FIELDS_QUERY,
    path: &["organization", "projectV2", "fields"],
    phase: Some("fields"),
    identity: node_id,
    expected_repository: None,
};
const PROJECT_ITEMS: ConnectionRead = ConnectionRead {
    query: PROJECT_ITEMS_QUERY,
    path: &["organization", "projectV2", "items"],
    phase: Some("items"),
    identity: node_id,
    expected_repository: None,
};
const ITEM_FIELD_VALUES: ConnectionRead = ConnectionRead {
    query: ITEM_FIELD_VALUES_QUERY,
    path: &["node", "fieldValues"],
    phase: None,
    identity: field_id,
    expected_repository: None,
};
pub(super) const ISSUE_LABELS: ConnectionRead = ConnectionRead {
    query: ISSUE_LABELS_QUERY,
    path: &["node", "labels"],
    phase: None,
    identity: node_id,
    expected_repository: None,
};
const ISSUE_TIMELINE: ConnectionRead = ConnectionRead {
    query: ISSUE_TIMELINE_QUERY,
    path: &["node", "timelineItems"],
    phase: None,
    identity: node_id,
    expected_repository: None,
};

// What the card sees while a load runs: which phase, and how far through it. No identifier, no
// title, nothing from the Project itself.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubProjectProgress {
    pub(super) phase: &'static str,
    pub(super) loaded: u64,
    pub(super) total: u64,
}

// The whole inventory, or nothing. Every item the Project holds is here, archived ones included
// and unreadable ones named by their type, so the page can count and disclose what it cannot use
// instead of quietly leaving it out. The closing pull requests' reverts and CI evidence arrive
// with github_project_merged_fetch and github_project_ci_fetch.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubProjectRead {
    project_id: String,
    number: i64,
    title: String,
    owner: String,
    pub(super) status_field: Option<StatusField>,
    pub(super) items: Vec<ProjectItem>,
    // Read-level totals of what the history read left out or could only partly check.
    pub(super) foreign_project_events: u32,
    pub(super) unreadable_closing_prs: u32,
    pub(super) closing_prs_capped: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusField {
    id: String,
    name: String,
    pub(super) options: Vec<StatusOption>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusOption {
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectItem {
    pub(super) id: String,
    item_type: String,
    pub(super) is_archived: bool,
    // When the card joined this Project.
    created_at: String,
    // The content's own type name, and None when there is nothing behind the card at all.
    content_type: Option<String>,
    status: Option<String>,
    // The card's last Status move names an option this board no longer has (a renamed or
    // retired column), so its current Status cannot be checked against its history.
    renamed_tail: bool,
    // The card's last Status move disagrees with its current Status and was recorded before the
    // read began: GitHub's timeline has no record of the move that reached the current Status.
    pub(super) unrecorded_status: bool,
    pub(super) issue: Option<ProjectIssue>,
    // The repository a pull request card lives in: the card is no work item, and its repository's
    // reviews and deployments are still read.
    pull_request: Option<ProjectPullRequest>,
}

impl ProjectItem {
    // The repository the card's issue or pull request lives in, as (id, name).
    fn repository(&self) -> Option<(&str, &str)> {
        match (&self.issue, &self.pull_request) {
            (Some(issue), _) => Some((&issue.repository_id, &issue.repository)),
            (None, Some(pull)) => Some((&pull.repository_id, &pull.repository)),
            (None, None) => None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPullRequest {
    repository_id: String,
    repository: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectIssue {
    id: String,
    number: i64,
    title: String,
    created_at: String,
    closed_at: Option<String>,
    updated_at: String,
    state: String,
    state_reason: Option<String>,
    repository_id: String,
    repository: String,
    parent_key: Option<String>,
    issue_type: Option<String>,
    // How many sub-issues GitHub counts under this issue: a parent groups work, it delivers none.
    sub_issue_count: u64,
    labels: Vec<String>,
    pub(super) label_events: Vec<LabelEvent>,
    // This Project's Status moves for the issue, in the timeline's own order.
    pub(super) status_events: Vec<StatusEvent>,
    // When the issue was added to and removed from this Project, in the timeline's own order.
    pub(super) membership_events: Vec<MembershipEvent>,
    // Moves recorded against another Project, or one this sign-in cannot read: left out. A
    // membership event on such a Project is dropped too, and not counted: it is not a move.
    pub(super) foreign_project_events: u32,
    // None when the closing pull requests are in a repository this sign-in cannot read.
    #[serde(serialize_with = "serialize_stage_one_closing_prs")]
    pub(super) closing_prs: Option<ClosingPrs>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelEvent {
    pub(super) id: String,
    pub(super) kind: &'static str,
    created_at: String,
    label_id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusEvent {
    created_at: String,
    pub(super) previous_status: String,
    pub(super) status: String,
    was_automated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipEvent {
    // "added" or "removed".
    kind: &'static str,
    created_at: String,
}

// A pull takes the floor as it starts: the generation it stamps refuses every older pull's
// result, and the cancel bit an earlier load left behind is this user action's to clear.
pub(super) fn start_project_pull(state: &GithubSession) -> u64 {
    state.pull_cancel.store(false, Ordering::SeqCst);
    state.pull_generation.fetch_add(1, Ordering::SeqCst) + 1
}

// Cancel is cooperative, like the device flow's: the bit stops the load at its next guard, and
// the generation moves on so an answer already on its way back cannot revive it.
pub(super) fn cancel_project_pull(state: &GithubSession) {
    state.pull_cancel.store(true, Ordering::SeqCst);
    state.pull_generation.fetch_add(1, Ordering::SeqCst);
}

// ---- The Project read ---------------------------------------------------------------
//
// Which Project to read is IDENTIFICATION, never a destination: the pasted reference is parsed
// into an owner and a number that travel as GraphQL variables, and every request still goes to
// the one fixed endpoint built from API_BASE. Nothing a page or a GitHub answer says can move a
// request to another host, which is what the byte guard in the tests pins.

struct ProjectRef {
    owner: String,
    number: i32,
}

// Whether an address names a loadable organisation Project; the debug-only live timing run
// validates its target with it before any window exists.
#[cfg(debug_assertions)]
pub(crate) fn is_project_address(address: &str) -> bool {
    parse_project_ref(address).is_ok()
}

// The address bar of an organisation Project board: /orgs/{owner}/projects/{number}, optionally
// inside one of its saved views. A view is a filter over the same Project, and the query and
// fragment are that view's own state, so both are ignored: this load returns the whole inventory.
// Anything else is refused before a request exists, and /users/ is refused by name.
fn parse_project_ref(project_ref: &str) -> Result<ProjectRef, GithubFailure> {
    let url = reqwest::Url::parse(project_ref).map_err(|_| GithubFailure::BadProjectRef)?;
    // The one host a board address may name is the login host itself, read back out of that
    // constant so no second host literal can drift from it.
    let names_login_host =
        reqwest::Url::parse(LOGIN_BASE).is_ok_and(|login| login.host_str() == url.host_str());
    // The authority of an https URL ends at the first slash after the scheme; credentials and a
    // port are parts of that authority, so a reference carrying either is not the board address.
    if url.scheme() != "https"
        || !names_login_host
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return Err(GithubFailure::BadProjectRef);
    }
    let mut segments: Vec<&str> = url
        .path_segments()
        .ok_or(GithubFailure::BadProjectRef)?
        .collect::<Vec<_>>();
    if segments.last() == Some(&"") {
        segments.pop();
    }
    let (scope, owner, number) = match segments.as_slice() {
        [scope, owner, "projects", number] => (*scope, *owner, *number),
        [scope, owner, "projects", number, "views", view] if positive_int(view).is_some() => {
            (*scope, *owner, *number)
        }
        _ => return Err(GithubFailure::BadProjectRef),
    };
    if !valid_login(owner) {
        return Err(GithubFailure::BadProjectRef);
    }
    let number = positive_int(number).ok_or(GithubFailure::BadProjectRef)?;
    match scope {
        "orgs" => Ok(ProjectRef {
            owner: owner.to_string(),
            number,
        }),
        // A GitHub App holds no permission over a user-owned Project and no fine-grained token can
        // reach one either, so the only remedy is moving the Project to an organisation: the
        // refusal carries it (docs/RESEARCH-github-projects-connector.md).
        "users" => Err(GithubFailure::PersonalProject),
        _ => Err(GithubFailure::BadProjectRef),
    }
}

// A positive GraphQL Int: digits only, so no sign, no whitespace and no value past Int's range
// reaches a variable.
fn positive_int(raw: &str) -> Option<i32> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<i32>().ok().filter(|n| *n > 0)
}

// GitHub's built-in Project column. A Project may rename it, and then its stages are unavailable
// rather than guessed at from some other single-select field.
const STATUS_FIELD_NAME: &str = "Status";

// The Project's Status column, with its options. They are a plain list on the field, not a second
// connection: there is no cursor to walk and no page of stages to miss.
fn parse_status_field(fields: &[Value]) -> Result<Option<StatusField>, GithubFailure> {
    let Some(field) = fields.iter().find(|f| {
        str_field(f, "dataType") == Some("SINGLE_SELECT")
            && str_field(f, "name").is_some_and(|n| n.eq_ignore_ascii_case(STATUS_FIELD_NAME))
    }) else {
        return Ok(None);
    };
    let mut options = Vec::new();
    for option in field
        .get("options")
        .and_then(Value::as_array)
        .ok_or(GithubFailure::BadJson)?
    {
        options.push(StatusOption {
            id: str_field(option, "id")
                .ok_or(GithubFailure::BadJson)?
                .to_string(),
            name: str_field(option, "name")
                .ok_or(GithubFailure::BadJson)?
                .to_string(),
        });
    }
    Ok(Some(StatusField {
        id: str_field(field, "id")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        name: str_field(field, "name")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        options,
    }))
}

// This item's Status: the single-select value whose FIELD is the Status field. Matching on that
// field's id, rather than on the first single-select value, is what keeps a second single-select
// column (a Priority, say) out of the Status the workflow editor will map.
fn is_status_value(value: &Value, status_field_id: &str) -> bool {
    str_field(value, "__typename") == Some("ProjectV2ItemFieldSingleSelectValue")
        && str_field(&value["field"], "id") == Some(status_field_id)
}

fn direct_status_name<'a>(node: &'a Value, field: &StatusField) -> Option<&'a str> {
    let value = &node["fieldValueByName"];
    if !is_status_value(value, &field.id) {
        return None;
    }
    str_field(value, "name").filter(|name| !name.trim().is_empty())
}

async fn read_first_field_values(
    ctx: &PullCtx<'_>,
    items: &mut [Value],
    field: &StatusField,
) -> Result<(), GithubFailure> {
    let mut fallback: Vec<_> = items
        .iter_mut()
        .filter(|item| direct_status_name(item, field).is_none())
        .collect();
    // Each batch asks for at most as many field-value pages as one legacy inventory page.
    for chunk in fallback.chunks_mut(100) {
        let ids: Vec<&str> = chunk
            .iter()
            .map(|item| str_field(item, "id").ok_or(GithubFailure::BadPage))
            .collect::<Result<_, _>>()?;
        let (data, _) = post_project_query(
            ctx,
            ITEM_FIELD_VALUES_FIRST_PAGES_QUERY,
            &json!({ "ids": ids }),
        )
        .await?;
        let nodes = data
            .get("nodes")
            .and_then(Value::as_array)
            .filter(|nodes| nodes.len() == chunk.len())
            .ok_or(GithubFailure::BadPage)?;
        for (item, node) in chunk.iter_mut().zip(nodes) {
            let page = &node["fieldValues"];
            if str_field(node, "id") != str_field(item, "id")
                || str_field(node, "__typename") != Some("ProjectV2Item")
                || !page.is_object()
            {
                return Err(GithubFailure::BadPage);
            }
            item["fieldValues"] = page.clone();
        }
    }
    Ok(())
}

// One Project item, kept whole: what kind of card it is, whether it is archived, what its content
// turned out to be, and the issue behind it when there is one. An item GitHub redacted, a draft
// and a pull request are all inventory members with no issue, never a failed read.
async fn read_item(
    ctx: &PullCtx<'_>,
    node: &Value,
    status_field: Option<&StatusField>,
    direct_status: bool,
    project_id: &str,
    // The first page of the issue's timeline, from `read_timelines`; Null for any other content.
    timeline: &Value,
) -> Result<ProjectItem, GithubFailure> {
    let id = str_field(node, "id")
        .ok_or(GithubFailure::BadJson)?
        .to_string();
    let created_at = github_instant(&node["createdAt"])
        .ok_or(GithubFailure::BadPage)?
        .to_string();
    let direct_name = status_field
        .filter(|_| direct_status)
        .and_then(|field| direct_status_name(node, field));
    let status = if let Some(name) = direct_name {
        Some(name.to_string())
    } else {
        let values = collect_connection(
            ctx,
            &ITEM_FIELD_VALUES,
            &json!({ "id": id }),
            Some(&node["fieldValues"]),
        )
        .await?;
        status_field
            .and_then(|field| values.iter().find(|v| is_status_value(v, &field.id)))
            .and_then(|v| str_field(v, "name").map(str::to_string))
    };
    let content = &node["content"];
    let content_type = str_field(content, "__typename").map(str::to_string);
    let (issue, pull_request) = match content_type.as_deref() {
        Some("Issue") => (
            Some(read_issue(ctx, content, project_id, timeline).await?),
            None,
        ),
        Some("PullRequest") => {
            let (repository_id, repository) = content_repository(content)?;
            let pull_request = ProjectPullRequest {
                repository_id,
                repository,
            };
            (None, Some(pull_request))
        }
        _ => (None, None),
    };
    let tail = match (status_field, issue.as_ref()) {
        (Some(field), Some(issue)) => tail_state(
            field,
            status.as_deref(),
            &created_at,
            &ctx.started_at,
            &issue.status_events,
        )?,
        _ => Tail::Agrees,
    };
    Ok(ProjectItem {
        item_type: str_field(node, "type")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        is_archived: node
            .get("isArchived")
            .and_then(Value::as_bool)
            .ok_or(GithubFailure::BadJson)?,
        created_at,
        status,
        renamed_tail: matches!(tail, Tail::Renamed),
        unrecorded_status: matches!(tail, Tail::Unrecorded),
        issue,
        pull_request,
        content_type,
        id,
    })
}

// The repository an issue or pull request lives in, as (id, name).
fn content_repository(content: &Value) -> Result<(String, String), GithubFailure> {
    let field = |name| {
        str_field(&content["repository"], name)
            .map(str::to_string)
            .ok_or(GithubFailure::BadJson)
    };
    Ok((field("id")?, field("nameWithOwner")?))
}

// The fence between a card's history and its current Status. The timeline has been walked to its
// end, so its last move since the card joined this Project should land where the card now stands.
// A card re-added with no move since never trips the fence, and a last move to a blank Status, a
// clear, agrees with an empty Status. A move to a name the board no longer offers is a renamed or
// retired column, flagged rather than checked. Any other last move that disagrees with the current
// Status (a move to another current option, a clear while the card holds a Status, or a current
// option while it holds none) was either recorded at or after the read began, a card moved while
// the read ran that would pair one moment's Status with another's history, and the read is
// refused; or recorded before it, so GitHub's timeline omitted the move that reached the current
// Status and the card is flagged. The read's start is the local clock, so the refusal assumes it
// is in step with GitHub's.
enum Tail {
    Agrees,
    Renamed,
    Unrecorded,
}

fn tail_state(
    field: &StatusField,
    current: Option<&str>,
    added_at: &str,
    started_at: &str,
    events: &[StatusEvent],
) -> Result<Tail, GithubFailure> {
    // The last by instant, a tie going to the later one in the timeline's own order.
    let Some(last) = events
        .iter()
        .filter(|e| e.created_at.as_str() >= added_at)
        .reduce(|a, b| if b.created_at >= a.created_at { b } else { a })
    else {
        return Ok(Tail::Agrees);
    };
    let agrees = if last.status.is_empty() {
        current.is_none()
    } else if !field.options.iter().any(|o| o.name == last.status) {
        return Ok(Tail::Renamed);
    } else {
        current == Some(last.status.as_str())
    };
    if agrees {
        Ok(Tail::Agrees)
    } else if last.created_at.as_str() >= started_at {
        Err(GithubFailure::InconsistentInventory)
    } else {
        Ok(Tail::Unrecorded)
    }
}

fn parse_status_event(node: &Value) -> Result<StatusEvent, GithubFailure> {
    Ok(StatusEvent {
        created_at: github_instant(&node["createdAt"])
            .ok_or(GithubFailure::BadPage)?
            .to_string(),
        previous_status: str_field(node, "previousStatus")
            .ok_or(GithubFailure::BadPage)?
            .to_string(),
        status: str_field(node, "status")
            .ok_or(GithubFailure::BadPage)?
            .to_string(),
        was_automated: node
            .get("wasAutomated")
            .and_then(Value::as_bool)
            .ok_or(GithubFailure::BadPage)?,
    })
}

// Evidence that must name an actual instant, not just the scalar's wire shape: label event times,
// the Project's creation, and the event times history recovery compares with it.
pub(super) fn calendar_instant(value: &Value) -> Option<&str> {
    let at = github_instant(value)?;
    let year: u32 = at[0..4].parse().ok()?;
    let month: usize = at[5..7].parse().ok()?;
    let day: u32 = at[8..10].parse().ok()?;
    let hour: u32 = at[11..13].parse().ok()?;
    let minute: u32 = at[14..16].parse().ok()?;
    let second: u32 = at[17..19].parse().ok()?;
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    (month > 0
        && month <= 12
        && day > 0
        && day <= days[month - 1]
        && hour < 24
        && minute < 60
        && second < 60)
        .then_some(at)
}

async fn read_issue(
    ctx: &PullCtx<'_>,
    content: &Value,
    project_id: &str,
    timeline: &Value,
) -> Result<ProjectIssue, GithubFailure> {
    let id = str_field(content, "id")
        .ok_or(GithubFailure::BadJson)?
        .to_string();
    let label_nodes = collect_connection(
        ctx,
        &ISSUE_LABELS,
        &json!({ "id": id }),
        Some(&content["labels"]),
    )
    .await?;
    let mut labels = Vec::with_capacity(label_nodes.len());
    for label in &label_nodes {
        labels.push(
            str_field(label, "name")
                .ok_or(GithubFailure::BadJson)?
                .to_string(),
        );
    }
    // The timeline holds this issue's Status moves, adds and removals on every Project it has
    // been on; only this Project's are kept, and the other Projects' moves are counted.
    let event_nodes =
        collect_connection(ctx, &ISSUE_TIMELINE, &json!({ "id": id }), Some(timeline)).await?;
    let mut status_events = Vec::with_capacity(event_nodes.len());
    let mut membership_events = Vec::new();
    let mut label_events = Vec::new();
    let mut foreign_project_events = 0;
    for node in &event_nodes {
        let label_kind = match str_field(node, "__typename") {
            Some("LabeledEvent") => Some("added"),
            Some("UnlabeledEvent") => Some("removed"),
            _ => None,
        };
        if let Some(kind) = label_kind {
            label_events.push(LabelEvent {
                id: str_field(node, "id")
                    .filter(|s| !s.trim().is_empty())
                    .ok_or(GithubFailure::BadPage)?
                    .to_string(),
                kind,
                created_at: calendar_instant(&node["createdAt"])
                    .ok_or(GithubFailure::BadPage)?
                    .to_string(),
                label_id: str_field(&node["label"], "id")
                    .filter(|s| !s.trim().is_empty())
                    .ok_or(GithubFailure::BadPage)?
                    .to_string(),
                name: str_field(&node["label"], "name")
                    .filter(|s| !s.trim().is_empty())
                    .ok_or(GithubFailure::BadPage)?
                    .to_string(),
            });
            continue;
        }
        let project = &node["project"];
        let own = project.as_str() != Some(UNREADABLE_MARK)
            && str_field(project, "id").ok_or(GithubFailure::BadPage)? == project_id;
        let kind = match str_field(node, "__typename") {
            Some("ProjectV2ItemStatusChangedEvent") => {
                let event = parse_status_event(node)?;
                if own {
                    status_events.push(event);
                } else {
                    foreign_project_events += 1;
                }
                continue;
            }
            Some("AddedToProjectV2Event") => "added",
            Some("RemovedFromProjectV2Event") => "removed",
            _ => return Err(GithubFailure::BadPage),
        };
        let created_at = github_instant(&node["createdAt"]).ok_or(GithubFailure::BadPage)?;
        if own {
            membership_events.push(MembershipEvent {
                kind,
                created_at: created_at.to_string(),
            });
        }
    }
    let closing_prs = parse_closing_prs(&content[CLOSING_PRS_KEY])?;
    let (repository_id, repository) = content_repository(content)?;
    let parent_key = match content.get("parent").ok_or(GithubFailure::BadJson)? {
        Value::Null => None,
        parent if parent.is_object() => {
            let number = u64_field(parent, "number")
                .filter(|n| *n > 0)
                .ok_or(GithubFailure::BadJson)?;
            let name = str_field(&parent["repository"], "nameWithOwner")
                .filter(|name| !name.trim().is_empty())
                .ok_or(GithubFailure::BadJson)?;
            Some(format!("{name}#{number}"))
        }
        _ => return Err(GithubFailure::BadJson),
    };
    Ok(ProjectIssue {
        id,
        number: content
            .get("number")
            .and_then(Value::as_i64)
            .ok_or(GithubFailure::BadJson)?,
        title: str_field(content, "title")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        created_at: str_field(content, "createdAt")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        closed_at: str_field(content, "closedAt").map(str::to_string),
        updated_at: str_field(content, "updatedAt")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        state: str_field(content, "state")
            .ok_or(GithubFailure::BadJson)?
            .to_string(),
        state_reason: str_field(content, "stateReason").map(str::to_string),
        repository_id,
        repository,
        parent_key,
        issue_type: str_field(&content["issueType"], "name").map(str::to_string),
        sub_issue_count: content["subIssuesSummary"]["total"]
            .as_u64()
            .ok_or(GithubFailure::BadJson)?,
        labels,
        label_events,
        status_events,
        membership_events,
        foreign_project_events,
        closing_prs,
    })
}

// One Project, complete or not at all. Identity first, so a Project this installation cannot see
// is one refusal carrying its remedy rather than four empty connections; then each connection on
// its own cursor; then the items themselves, with paged field values when needed and any labels
// that ran past their first page.
pub(super) async fn project_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    project_ref: &str,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<GithubProjectRead, GithubFailure> {
    // A reference that is not a board address is refused before a credential is taken, so it has
    // no epoch and nothing to settle.
    let target = parse_project_ref(project_ref)?;
    let mut ctx = begin_pull(client, api_base, state, on_progress).await?;
    let epoch = ctx.epoch;
    let outcome = project_fetch_body(&mut ctx, target).await;
    let result = settle_project_fetch(state, epoch, &ctx.token, outcome);
    ctx.log_read("project_fetch", result.as_ref().err());
    result
}

async fn project_fetch_body(
    ctx: &mut PullCtx<'_>,
    target: ProjectRef,
) -> Result<GithubProjectRead, GithubFailure> {
    let vars = json!({ "org": target.owner.as_str(), "number": target.number });

    let (identity, headers) = post_project_query(ctx, PROJECT_IDENTITY_QUERY, &vars).await?;
    let project = &identity["organization"]["projectV2"];
    // The Project answered null: the app's installation on the organisation and the signed-in
    // user's own access to the Project are the two things to check.
    if !project.is_object() {
        return Err(GithubFailure::ProjectUnreadable);
    }
    let project_id = str_field(project, "id")
        .ok_or(GithubFailure::BadJson)?
        .to_string();
    let number = project
        .get("number")
        .and_then(Value::as_i64)
        .ok_or(GithubFailure::BadJson)?;
    let title = str_field(project, "title")
        .ok_or(GithubFailure::BadJson)?
        .to_string();
    let created_at = calendar_instant(&project["createdAt"])
        .ok_or(GithubFailure::BadJson)?
        .to_string();
    let remaining = identity["rateLimit"]
        .get("remaining")
        .and_then(Value::as_u64)
        .ok_or(GithubFailure::BadJson)?;
    let item_total = project["items"]
        .get("totalCount")
        .and_then(Value::as_u64)
        .ok_or(GithubFailure::BadJson)?;
    let reset = unique_header_value(&headers, "x-ratelimit-reset", parse_numeric_header);
    // Refuse before the walk when GitHub's reported remaining budget cannot cover the ordinary read estimate.
    if remaining < read_cost(item_total) {
        return Err(project_budget_error(reset));
    }
    ctx.project_recovery = Some(Mutex::new(ProjectRecoveryBudget {
        baseline: read_cost(item_total),
        allowance: remaining - read_cost(item_total),
        spent: 0,
        latest: None,
        project_created_at: created_at,
    }));
    ctx.report("project", 0, 0);

    let fields = collect_connection(ctx, &PROJECT_FIELDS, &vars, None).await?;
    let status_field = parse_status_field(&fields)?;
    // GitHub returns the first field with this name. Only the complete catalog can tell us
    // whether that name can refer to any field other than the selected Status.
    let direct_status = status_field.as_ref().filter(|field| {
        fields.iter().all(|entry| {
            str_field(entry, "name").is_some_and(|name| {
                !name.eq_ignore_ascii_case(&field.name)
                    || str_field(entry, "id") == Some(field.id.as_str())
            })
        })
    });
    let item_nodes = if let Some(field) = direct_status {
        let mut vars = vars;
        vars["statusName"] = json!(field.name);
        let items_read = ConnectionRead {
            query: PROJECT_ITEMS_BY_STATUS_QUERY,
            ..PROJECT_ITEMS
        };
        let mut nodes = collect_connection(ctx, &items_read, &vars, None).await?;
        read_first_field_values(ctx, &mut nodes, field).await?;
        nodes
    } else {
        collect_connection(ctx, &PROJECT_ITEMS, &vars, None).await?
    };

    let total = item_nodes.len() as u64;
    let mut items = Vec::with_capacity(item_nodes.len());
    for chunk in item_nodes.chunks(TIMELINE_BATCH) {
        let ids: Vec<String> = chunk
            .iter()
            .map(|node| &node["content"])
            .filter(|content| str_field(content, "__typename") == Some("Issue"))
            .filter_map(|content| str_field(content, "id").map(str::to_string))
            .collect();
        let timelines = read_timelines(ctx, &ids).await?;
        for node in chunk {
            let timeline = str_field(&node["content"], "id")
                .and_then(|id| timelines.get(id))
                .unwrap_or(&Value::Null);
            items.push(
                read_item(
                    ctx,
                    node,
                    status_field.as_ref(),
                    direct_status.is_some(),
                    &project_id,
                    timeline,
                )
                .await?,
            );
            let done = items.len() as u64;
            if done.is_multiple_of(DETAIL_PROGRESS_STEP) || done == total {
                ctx.report("details", done, total);
            }
        }
    }
    let closing: Vec<ClosingPrs> = items
        .iter()
        .filter_map(|item| item.issue.as_ref())
        .filter_map(|issue| issue.closing_prs.clone())
        .collect();
    // Copies of one pull request that disagree refuse the read before it becomes a dashboard.
    merged_closing_reviews(&closing)?;
    let repositories = item_repositories(&items)?;
    // The last fence: everything below this line is a dashboard, and a load the user cancelled or
    // a newer one superseded must not become one.
    ctx.guard()?;
    remember_project_stages(ctx, &project_id, closing, repositories, remaining, reset);
    let issues = || items.iter().filter_map(|i| i.issue.as_ref());
    let foreign_project_events = issues().map(|i| i.foreign_project_events).sum();
    let unreadable_closing_prs = issues().filter(|i| i.closing_prs.is_none()).count() as u32;
    let closing_prs_capped = issues()
        .filter(|i| i.closing_prs.as_ref().is_some_and(|c| c.capped))
        .count() as u32;
    Ok(GithubProjectRead {
        project_id,
        number,
        title,
        owner: target.owner,
        status_field,
        items,
        foreign_project_events,
        unreadable_closing_prs,
        closing_prs_capped,
    })
}

// ---- The Project merged read ----------------------------------------------------------------
//
// A Project read answers its cards and history before any merged pull request is read, so the
// dashboard does not wait for them. It leaves every issue's closing pull requests here, and
// github_project_merged_fetch reads the merged ones once the dashboard is up: the page never names
// what to read, so the read can only spend the credential on what this process already chose. It
// is one load with the read before it, so that read's point budget moves here and carries on.

// Memory only, and no Debug like the session.
pub(super) struct ProjectMergedPending {
    epoch: u64,
    project_id: String,
    // Each issue's closing pull requests, unmerged ones included: the merged read answers for
    // every one of them once.
    closing: Vec<ClosingPrs>,
    budget: ProjectRecoveryBudget,
    // What the identity read reported: the points left this hour and the reset its header named.
    remaining: u64,
    reset: Option<u64>,
}

// The repositories the last Project read's items live in, which github_project_engineering_fetch
// reads the pull request reviews and deployments of. As with the merged read, the page never names
// what to read. Memory only, and no Debug like the session.
pub(super) struct ProjectEngineeringPending {
    pub(super) epoch: u64,
    pub(super) repositories: Vec<RepositoryConnectionIdentity>,
}

// The repositories the issue and pull request cards live in, the one holding the most cards first
// and equals by name. An id GitHub gave two names, or a name it gave two ids, refuses the read.
fn item_repositories(
    items: &[ProjectItem],
) -> Result<Vec<RepositoryConnectionIdentity>, GithubFailure> {
    let mut counted: Vec<(RepositoryConnectionIdentity, usize)> = Vec::new();
    for (id, name) in items.iter().filter_map(ProjectItem::repository) {
        match counted
            .iter_mut()
            .find(|(known, _)| known.id == id || known.name_with_owner == name)
        {
            Some((known, cards)) if known.id == id && known.name_with_owner == name => *cards += 1,
            Some(_) => return Err(GithubFailure::InconsistentInventory),
            None => counted.push((
                RepositoryConnectionIdentity {
                    id: id.to_string(),
                    name_with_owner: name.to_string(),
                },
                1,
            )),
        }
    }
    counted.sort_by(|(a, a_cards), (b, b_cards)| {
        b_cards
            .cmp(a_cards)
            .then_with(|| a.name_with_owner.cmp(&b.name_with_owner))
    });
    Ok(counted
        .into_iter()
        .map(|(repository, _)| repository)
        .collect())
}

// Each read replaces what the last one left: its merged read, the CI read that one left, its
// engineering read, and the set a spent REST budget left for github_ci_retry. Only a read still
// current writes, under the lock a disconnect clears the slots under.
fn remember_project_stages(
    ctx: &mut PullCtx<'_>,
    project_id: &str,
    closing: Vec<ClosingPrs>,
    repositories: Vec<RepositoryConnectionIdentity>,
    remaining: u64,
    reset: Option<u64>,
) {
    let pending = ProjectMergedPending {
        epoch: ctx.epoch,
        project_id: project_id.to_string(),
        closing,
        budget: ctx
            .project_recovery
            .take()
            .expect("Project budget exists")
            .into_inner()
            .unwrap_or_else(|e| e.into_inner()),
        remaining,
        reset,
    };
    let cell = lock_field(&ctx.state.cell);
    if pull_is_current(&cell, ctx.state, ctx.epoch, ctx.generation) {
        *lock_field(&ctx.state.project_merged_pending) = Some(pending);
        *lock_field(&ctx.state.project_engineering_pending) = Some(ProjectEngineeringPending {
            epoch: ctx.epoch,
            repositories,
        });
        *lock_field(&ctx.state.project_ci_pending) = None;
        *lock_field(&ctx.state.ci_pending) = None;
    }
}

// What the merged read hands the page: the permissions the CI read runs under, and each closing
// pull request's reverts and CI state, merged or not, once each. A pull request the CI read owes
// is `notread`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubProjectMergedRead {
    project_id: String,
    pub(super) ci_permissions: CiPermissions,
    pub(super) updates: Vec<ClosingEvidenceUpdate>,
    // For the log line only: never sent to the page.
    #[serde(skip)]
    pub(super) ci_route_actions: usize,
    #[serde(skip)]
    pub(super) ci_route_fallback: usize,
}

// The slot is taken before the pull takes the floor, so a refusal stamps no generation and
// supersedes no read in flight. A read that fails does not put it back: the page asks for a load.
pub(super) async fn project_merged_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
) -> Result<GithubProjectMergedRead, GithubFailure> {
    let pending = {
        let cell = lock_field(&state.cell);
        let mut slot = lock_field(&state.project_merged_pending);
        slot.take().filter(|pending| pending.epoch == cell.epoch)
    };
    let Some(pending) = pending else {
        return Err(GithubFailure::NothingPending);
    };
    let ctx = begin_pull(client, api_base, state, &|_| {}).await?;
    // A sign-in installed between the check and the pull: its credential is not the one the read
    // was owed under.
    if ctx.epoch != pending.epoch {
        return Err(GithubFailure::NothingPending);
    }
    let outcome = project_merged_fetch_body(&ctx, pending).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("project_merged_fetch", result.as_ref().err());
    result
}

async fn project_merged_fetch_body(
    ctx: &PullCtx<'_>,
    pending: ProjectMergedPending,
) -> Result<GithubProjectMergedRead, GithubFailure> {
    let ProjectMergedPending {
        project_id,
        mut closing,
        budget,
        remaining,
        reset,
        ..
    } = pending;
    let merged = merged_closing_reviews(&closing)?;
    // The items spent the read's own cost; the references must fit in what the identity read's
    // budget has left, or the read is refused before their first batch.
    let merged_cost = merged_pulls_read_cost(merged.len());
    if remaining < budget.baseline + budget.spent + merged_cost {
        return Err(project_budget_error(
            budget.latest.as_ref().map(|latest| latest.reset).or(reset),
        ));
    }
    if let Some(latest) = &budget.latest {
        if latest.remaining < merged_cost {
            return Err(project_budget_error(Some(latest.reset)));
        }
    }
    let pulls = read_merged_pulls(ctx, &merged, PROJECT_MERGED_PULLS_BATCH).await?;
    let subjects = closing_ci_subjects(&merged, &pulls);
    let ci_permissions = read_ci_permissions(ctx).await?;
    let routed = |route| {
        merged
            .iter()
            .filter(|pr| ci_route(&ci_permissions, &pr.repository) == Some(route))
            .count()
    };
    let (ci_route_actions, ci_route_fallback) =
        (routed(CiRoute::Actions), routed(CiRoute::Fallback));
    let not_read: std::collections::HashMap<String, CiEvidence> = subjects
        .iter()
        .filter(|pr| ci_route(&ci_permissions, &pr.repository).is_some())
        .map(|pr| (pr.id.clone(), CiEvidence::NotRead))
        .collect();
    apply_closing_evidence(closing.iter_mut(), &pulls, &not_read);
    let mut updated = std::collections::HashSet::new();
    let updates = closing
        .iter()
        .flat_map(|prs| &prs.reviews)
        .filter(|pr| updated.insert(pr.id.as_str()))
        .map(|pr| ClosingEvidenceUpdate {
            id: pr.id.clone(),
            reverts: pr.reverts.clone(),
            reverts_capped: pr.reverts_capped,
            ci: pr.ci.clone(),
        })
        .collect();
    ctx.guard()?;
    remember_project_ci(ctx, &project_id, subjects, &ci_permissions);
    Ok(GithubProjectMergedRead {
        project_id,
        ci_permissions,
        updates,
        ci_route_actions,
        ci_route_fallback,
    })
}

// ---- The Project CI read --------------------------------------------------------------------
//
// The merged read answers before any CI request, so the dashboard does not wait for them. It
// leaves what is owed here, and github_project_ci_fetch reads it in the order the merged read
// named the pull requests, under the same fences and with the same page-names-nothing rule.

// Memory only, and no Debug like the session.
pub(super) struct ProjectCiPending {
    epoch: u64,
    project_id: String,
    subjects: Vec<CiSubject>,
    permissions: CiPermissions,
}

// Each merged read replaces what the last one left, with nothing when no pull request is routed.
// Only a read still current writes, under the lock a disconnect clears the slot under.
fn remember_project_ci(
    ctx: &PullCtx<'_>,
    project_id: &str,
    subjects: Vec<CiSubject>,
    permissions: &CiPermissions,
) {
    let pending = subjects
        .iter()
        .any(|pr| ci_route(permissions, &pr.repository).is_some())
        .then(|| ProjectCiPending {
            epoch: ctx.epoch,
            project_id: project_id.to_string(),
            subjects,
            permissions: permissions.clone(),
        });
    let cell = lock_field(&ctx.state.cell);
    if pull_is_current(&cell, ctx.state, ctx.epoch, ctx.generation) {
        *lock_field(&ctx.state.project_ci_pending) = pending;
    }
}

// What the CI read hands the page at the end: one verdict per routed pull request, in read order,
// and when the REST budget comes back if it ran out. `updates` is complete, because a channel's
// delivery relative to this answer is not guaranteed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubProjectCiRead {
    project_id: String,
    ci_budget_reset: Option<String>,
    pub(super) updates: Vec<CiUpdate>,
    // For the log line only: never sent to the page.
    #[serde(skip)]
    pub(super) ci_cache: CiCacheNote,
}

// The slot is taken before the pull takes the floor, so a refusal stamps no generation and
// supersedes no read in flight. A read that fails does not put it back: the page asks for a load.
pub(super) async fn project_ci_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    ci_cache: Option<&Path>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
) -> Result<GithubProjectCiRead, GithubFailure> {
    let pending = {
        let cell = lock_field(&state.cell);
        let mut slot = lock_field(&state.project_ci_pending);
        slot.take().filter(|pending| pending.epoch == cell.epoch)
    };
    let Some(pending) = pending else {
        return Err(GithubFailure::NothingPending);
    };
    let ctx = begin_pull(client, api_base, state, &|_| {}).await?;
    // A sign-in installed between the check and the pull: its credential is not the one the read
    // was owed under.
    if ctx.epoch != pending.epoch {
        return Err(GithubFailure::NothingPending);
    }
    let outcome = project_ci_fetch_body(&ctx, pending, ci_cache, on_settled).await;
    let result = settle_project_fetch(state, ctx.epoch, &ctx.token, outcome);
    ctx.log_read("project_ci_fetch", result.as_ref().err());
    result
}

async fn project_ci_fetch_body(
    ctx: &PullCtx<'_>,
    pending: ProjectCiPending,
    ci_cache: Option<&Path>,
    on_settled: &(dyn Fn(Vec<CiUpdate>) + Sync),
) -> Result<GithubProjectCiRead, GithubFailure> {
    // A budget verdict travels only in the answer, beside the reset it names. Once the budget is
    // spent the rest settle with no request, so the answer follows at once.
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
        OnRateLimit::Settle,
    )
    .await?;
    ctx.guard()?;
    // A lost connection fails the stage, so the page shows the saved Project rather than saving
    // unread verdicts; like any failure it leaves nothing owed a retry.
    if network_failed {
        return Err(GithubFailure::NetworkError);
    }
    remember_ci_pending(ctx, &pending.project_id, &pending.subjects, &ci);
    let ci_budget_reset = earliest_budget_reset(ci.values());
    let updates = pending
        .subjects
        .iter()
        .filter(|pr| ci_route(&pending.permissions, &pr.repository).is_some())
        .map(|pr| CiUpdate {
            id: pr.id.clone(),
            ci: ci.remove(&pr.id),
        })
        .collect();
    Ok(GithubProjectCiRead {
        project_id: pending.project_id,
        ci_budget_reset,
        updates,
        ci_cache: ci_cache_note,
    })
}

// GitHub's points for the whole read, rounded up. The estimate reserves five points per page
// for the inventory, its nested connections and a first-page field-values batch of up to 100 items.
// Five fixed points cover identity, fields and continuations. Each batch of twenty items' timelines
// costs one further point.
fn read_cost(item_total: u64) -> u64 {
    5 * item_total.div_ceil(100) + item_total.div_ceil(20) + 5
}

// How many merged closing pull requests one request reads, the batch the point budget counts.
const PROJECT_MERGED_PULLS_BATCH: usize = 10;

// Each batch of merged closing pull requests costs one point more.
fn merged_pulls_read_cost(merged: usize) -> u64 {
    merged.div_ceil(PROJECT_MERGED_PULLS_BATCH) as u64
}

// A GraphQL answer is an HTTP 200 whether GitHub honoured it or not, so the body is the second
// half of the status. An `errors` array stops the load whatever else came with it: partial data
// beside an error is half a Project, and half a Project would read as a whole one. The
// exceptions are the refusals `mark_tolerated` names, each of which costs one counted number
// rather than the read.
pub(super) fn classify_project_response(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &Value,
) -> Result<Value, GithubFailure> {
    classify_status(status, headers)?;
    let envelope = body.as_object().ok_or(GithubFailure::BadJson)?;
    let mut data = envelope.get("data").cloned();
    if let Some(errors) = envelope.get("errors") {
        let errors = errors.as_array().ok_or(GithubFailure::BadJson)?;
        let mut refused = Vec::new();
        for error in errors {
            if !data.as_mut().is_some_and(|d| mark_tolerated(d, error)) {
                refused.push(error.clone());
            }
        }
        if !refused.is_empty() {
            return Err(classify_query_errors(&refused, headers));
        }
    }
    let data = data.ok_or(GithubFailure::BadJson)?;
    if !data.is_object() {
        return Err(GithubFailure::BadJson);
    }
    Ok(data)
}

#[cfg(test)]
mod tests;
