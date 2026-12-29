// GraphQL answers as the Project and repository reads share them: the refusals a read tolerates, the
// classification of the rest, and the walk of one connection to its end.

use super::{
    post_project_query, rate_limit_kind, read_timeline_page, str_field,
    validate_repository_connection_response, ConnectionRead, GithubFailure, Identity, PullCtx,
    ISSUE_TIMELINE_QUERY,
};

use serde_json::{json, Value};

// What a tolerated refusal leaves in the answer, in place of the null GitHub sent: the parser
// then tells it apart from the same null arriving with no error beside it, which stays a failed
// read, except that a null or missing entry in a closing pull request list is unreadable without
// an error too. The four shapes are a timeline event recorded against a Project this sign-in
// cannot see (FORBIDDEN at `…/timelineItems/nodes/<j>/project`), closing pull requests it cannot read
// (FORBIDDEN or NOT_FOUND anywhere under `closedByPullRequestsReferences`), a pull request
// referencing a merged closing one that it cannot read (FORBIDDEN or NOT_FOUND at
// `nodes/<i>/crossRefs/nodes/<j>/source`), and a merged closing pull request's head repository it
// cannot read (FORBIDDEN or NOT_FOUND at `nodes/<i>/headRepository`). An error of any of these
// shapes whose path does not lead to that spot in the data is not tolerated.
pub(super) const UNREADABLE_MARK: &str = "flowgauge:unreadable";
pub(super) const CLOSING_PRS_KEY: &str = "closedByPullRequestsReferences";

pub(super) fn mark_tolerated(data: &mut Value, error: &Value) -> bool {
    let Some(path) = error.get("path").and_then(Value::as_array) else {
        return false;
    };
    let kind = str_field(error, "type");
    if let [.., timeline, nodes, index, project] = path.as_slice() {
        if kind == Some("FORBIDDEN")
            && timeline == "timelineItems"
            && nodes == "nodes"
            && index.is_u64()
            && project == "project"
        {
            return match walk_mut(data, &path[..path.len() - 1]) {
                Some(event) if event.get("project") == Some(&Value::Null) => {
                    event["project"] = json!(UNREADABLE_MARK);
                    true
                }
                _ => false,
            };
        }
    }
    if !matches!(kind, Some("FORBIDDEN" | "NOT_FOUND")) {
        return false;
    }
    if let [pulls, index, refs, nodes, ref_index, source] = path.as_slice() {
        if pulls == "nodes"
            && index.is_u64()
            && refs == "crossRefs"
            && nodes == "nodes"
            && ref_index.is_u64()
            && source == "source"
        {
            return match walk_mut(data, &path[..path.len() - 1]) {
                Some(event) if event.get("source") == Some(&Value::Null) => {
                    event["source"] = json!(UNREADABLE_MARK);
                    true
                }
                _ => false,
            };
        }
    }
    if let [pulls, index, head_repository] = path.as_slice() {
        if pulls == "nodes" && index.is_u64() && head_repository == "headRepository" {
            return match walk_mut(data, &path[..path.len() - 1]) {
                Some(pull) if pull.get("headRepository") == Some(&Value::Null) => {
                    pull["headRepository"] = json!(UNREADABLE_MARK);
                    true
                }
                _ => false,
            };
        }
    }
    let Some(at) = path.iter().position(|s| s == CLOSING_PRS_KEY) else {
        return false;
    };
    match walk_mut(data, &path[..at]).and_then(|content| content.get_mut(CLOSING_PRS_KEY)) {
        Some(connection) => {
            *connection = json!(UNREADABLE_MARK);
            true
        }
        None => false,
    }
}

// Follow a GraphQL error path (object keys and list indexes) into the answer.
pub(super) fn walk_mut<'a>(data: &'a mut Value, path: &[Value]) -> Option<&'a mut Value> {
    path.iter().try_fold(data, |value, step| match step {
        Value::String(key) => value.get_mut(key.as_str()),
        Value::Number(index) => value.get_mut(usize::try_from(index.as_u64()?).ok()?),
        _ => None,
    })
}

// A refusal for a reason the card cannot name is a query error. The message itself never travels:
// it can carry issue text, and a kind is what the page needs.
pub(super) fn classify_query_errors(
    errors: &[Value],
    headers: &reqwest::header::HeaderMap,
) -> GithubFailure {
    let kinds: Vec<&str> = errors.iter().filter_map(|e| str_field(e, "type")).collect();
    if kinds.contains(&"RATE_LIMITED") {
        return rate_limit_kind(429, headers).expect("429 always has a rate-limit kind");
    }
    if kinds
        .iter()
        .any(|k| matches!(*k, "NOT_FOUND" | "FORBIDDEN" | "INSUFFICIENT_SCOPES"))
    {
        return GithubFailure::ProjectUnreadable;
    }
    GithubFailure::QueryError
}

// One page of a GraphQL connection, in the shape the pagination guide documents.
pub(super) struct ConnectionPage {
    pub(super) total: u64,
    pub(super) nodes: Vec<Value>,
    // Where the next page starts, and Some ONLY while more pages exist.
    pub(super) next_cursor: Option<String>,
}

// A page that says more is coming but names no cursor would either walk the same page forever or
// drop the rest of the inventory, and a connection the app cannot read comes back null with no
// error beside it. Both are a failed read, never a short one.
pub(super) fn parse_connection_page(page: &Value) -> Result<ConnectionPage, GithubFailure> {
    let total = page
        .get("totalCount")
        .and_then(Value::as_u64)
        .ok_or(GithubFailure::BadPage)?;
    let nodes = page
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or(GithubFailure::BadPage)?
        .clone();
    let info = page.get("pageInfo").ok_or(GithubFailure::BadPage)?;
    let has_next = info
        .get("hasNextPage")
        .and_then(Value::as_bool)
        .ok_or(GithubFailure::BadPage)?;
    let next_cursor = match (has_next, str_field(info, "endCursor")) {
        (false, _) => None,
        (true, Some(cursor)) if !cursor.is_empty() => Some(cursor.to_string()),
        (true, _) => return Err(GithubFailure::BadPage),
    };
    Ok(ConnectionPage {
        total,
        nodes,
        next_cursor,
    })
}

// How often the per-item pass reports: often enough for a moving count on a six-hundred-item
// Project, seldom enough not to flood the channel.
pub(super) const DETAIL_PROGRESS_STEP: u64 = 25;

// One connection, walked to its end on its OWN cursor. GitHub's pagination guide is the whole
// happy path: ask for a page, keep the nodes, follow endCursor while hasNextPage. The rest are
// the answers that cannot be trusted — a cursor already walked, a total that moved under the
// load, a node handed back twice or without its identity, or fewer nodes in the end than the
// Project said it held.
// A short inventory is indistinguishable from a real one once it reaches the metrics, so every
// one of them stops the load instead.
pub(super) async fn collect_connection(
    ctx: &PullCtx<'_>,
    read: &ConnectionRead,
    vars: &Value,
    // The page already in hand, for a connection nested inside another read's nodes.
    first_page: Option<&Value>,
) -> Result<Vec<Value>, GithubFailure> {
    if read.expected_repository.is_some() && first_page.is_some() {
        return Err(GithubFailure::BadPage);
    }
    let mut page = match first_page {
        Some(seed) => parse_connection_page(seed)?,
        None => {
            let (data, _) = post_project_query(ctx, read.query, &with_cursor(vars, None)).await?;
            if let Some(expected) = &read.expected_repository {
                validate_repository_connection_response(&data, expected)?;
            }
            parse_connection_page(pick(&data, read.path))?
        }
    };
    let total = page.total;
    let mut nodes: Vec<Value> = Vec::new();
    let mut identities: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut walked: std::collections::HashSet<String> = std::collections::HashSet::new();
    loop {
        if page.total != total {
            return Err(GithubFailure::InconsistentInventory);
        }
        for node in &page.nodes {
            match (read.identity)(node) {
                Identity::Known(id) if identities.insert(id.to_string()) => {}
                Identity::Unasked => {}
                Identity::Known(_) | Identity::Missing => {
                    return Err(GithubFailure::InconsistentInventory);
                }
            }
        }
        nodes.append(&mut page.nodes);
        if let Some(phase) = read.phase {
            ctx.report(phase, nodes.len() as u64, total);
        }
        let Some(cursor) = page.next_cursor else {
            break;
        };
        if !walked.insert(cursor.clone()) {
            return Err(GithubFailure::BadPage);
        }
        let variables = with_cursor(vars, Some(&cursor));
        let (data, _) = if read.query == ISSUE_TIMELINE_QUERY {
            read_timeline_page(ctx, read.query, &variables, nodes.len() as u64, Some(total)).await?
        } else {
            post_project_query(ctx, read.query, &variables).await?
        };
        if let Some(expected) = &read.expected_repository {
            validate_repository_connection_response(&data, expected)?;
        }
        page = parse_connection_page(pick(&data, read.path))?;
    }
    if nodes.len() as u64 != total {
        return Err(GithubFailure::InconsistentInventory);
    }
    Ok(nodes)
}

// The page cursor travels as a variable, never in the query text.
pub(super) fn with_cursor(vars: &Value, cursor: Option<&str>) -> Value {
    let mut vars = vars.clone();
    vars["cursor"] = cursor.map_or(Value::Null, |c| json!(c));
    vars
}

// Walk to the connection inside the answer. A missing or null step leaves Value::Null, which
// parse_connection_page refuses as a page that cannot be walked.
pub(super) fn pick<'a>(data: &'a Value, path: &[&str]) -> &'a Value {
    path.iter().fold(data, |value, step| &value[*step])
}

#[cfg(test)]
mod tests;
