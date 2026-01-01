use std::sync::atomic::AtomicBool;

use super::failure::JiraFailure;
use super::session::resolve_session;
use super::transport::{get_json, parse_page_meta, startat_done, MAX_SEARCH_PAGES, PACE};
use super::validate::{valid_project, valid_site};
use super::JiraSession;
use crate::diagnostics::{event_line, result_detail};
use serde_json::{json, Value};
use tauri::State;

// jira_boards' own count cap (a server that ignores startAt would otherwise return 500 dupes
// forever) — file-scope so the pure boards_step classifier + its test can see it.
const BOARD_CAP: usize = 500;
// jira_projects' own count cap, same rationale as BOARD_CAP — file-scope so the pure
// projects_step classifier + its test can see it.
const PROJECT_CAP: usize = 500;
// jira_boards' per-iteration decision, pulled out pure so the ordering (a clean end wins even
// AT the cap) is unit-tested rather than only exercised live. Mirrors jira_fetch's `partial`
// convention: BOARD_CAP or the MAX_SEARCH_PAGES backstop both mean the list was cut short.
enum BoardsStep {
    Continue,
    Done,
    Truncated,
}
fn boards_step(startat_done: bool, values_len: usize, pages_fetched: u32) -> BoardsStep {
    if startat_done {
        BoardsStep::Done
    } else if values_len >= BOARD_CAP || pages_fetched >= MAX_SEARCH_PAGES {
        BoardsStep::Truncated
    } else {
        BoardsStep::Continue
    }
}

// jira_projects' per-iteration decision — mirrors boards_step exactly (same ordering: a clean
// end wins even AT the cap), tested against PROJECT_CAP instead of BOARD_CAP. Reuses BoardsStep
// rather than forking a new enum since the three outcomes are identical.
fn projects_step(startat_done: bool, values_len: usize, pages_fetched: u32) -> BoardsStep {
    if startat_done {
        BoardsStep::Done
    } else if values_len >= PROJECT_CAP || pages_fetched >= MAX_SEARCH_PAGES {
        BoardsStep::Truncated
    } else {
        BoardsStep::Continue
    }
}

// List the connected user's boards (paged, incl. each board's `location` →
// projectKey, which the JS uses to drive the issue fetch + project-statuses call).
// Thin transport: returns the raw combined `{ values }`; the JS picks/filters.
// Logging wrapper: logs the outcome (ok / error-kind) so a FAILED board list is visible in the
// diagnostic log, not just a success — uniform with jira_fields / connect / fetch (the impl is
// split out to keep its `?` early-returns intact). The failure names an endpoint label at most.
#[tauri::command]
pub async fn jira_boards(
    state: State<'_, JiraSession>,
    site: String,
    project: Option<String>,
) -> Result<Value, JiraFailure> {
    let r = jira_boards_impl(state, site, project).await;
    log::info!("{}", event_line("boards", &result_detail(&r)));
    r
}

async fn jira_boards_impl(
    state: State<'_, JiraSession>,
    site: String,
    project: Option<String>,
) -> Result<Value, JiraFailure> {
    if !valid_site(&site) {
        return Err(JiraFailure::InvalidSite);
    }
    // A provided project filters the /board listing to that project's boards (team-managed and
    // company-managed alike take projectKeyOrId — docs/SPEC-jira-data-capture.md §11); None keeps
    // the full listing byte-for-byte.
    // valid_project already rejects empty, so a validated Some(p) is always non-empty by construction.
    if let Some(p) = &project {
        if !valid_project(p) {
            return Err(JiraFailure::InvalidProject);
        }
    }
    let (auth, client, base, _) = resolve_session(&state, &site)?;
    let no_cancel = AtomicBool::new(false); // boards listing isn't user-cancellable
    let mut values: Vec<Value> = Vec::new();
    let mut start_at: u64 = 0;
    let mut seen_first_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut pages: u32 = 0;
    let mut partial = false;
    loop {
        let mut params: Vec<(&str, String)> = vec![
            ("startAt", start_at.to_string()),
            ("maxResults", "50".to_string()),
        ];
        if let Some(p) = &project {
            params.push(("projectKeyOrId", p.clone()));
        }
        let url = reqwest::Url::parse_with_params(&format!("{base}/rest/agile/1.0/board"), &params)
            .map_err(|_| JiraFailure::BadUrl)?;
        let page = get_json(&client, url, &auth, "/board", &no_cancel).await?;
        let vals = page
            .get("values")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let n = vals.len() as u64;
        // Stall guard (mirrors the /search/jql loop): if a non-empty page's FIRST board id repeats
        // the previous page's, the startAt cursor isn't advancing — stop before appending the same
        // page until BOARD_CAP (a server that ignores startAt would otherwise return 500 dupes).
        // A stall is itself a truncation — never a silent all-boards claim.
        let first_id = vals
            .first()
            .and_then(|b| b.get("id"))
            .map(|v| v.to_string());
        if let Some(id) = &first_id {
            if !seen_first_ids.insert(id.clone()) {
                partial = true;
                break;
            }
        }
        values.extend(vals);
        pages += 1;
        // Shared termination (the agile board endpoint can OMIT total — startat_done treats an
        // absent total as "keep paging", never "truncate at page 1") plus the BOARD_CAP count cap
        // and the MAX_SEARCH_PAGES backstop — mirrored in boards_step, unit-tested for ordering.
        match boards_step(
            startat_done(&parse_page_meta(&page), start_at, n),
            values.len(),
            pages,
        ) {
            BoardsStep::Done => break,
            BoardsStep::Truncated => {
                partial = true;
                break;
            }
            BoardsStep::Continue => {}
        }
        start_at += n;
        tokio::time::sleep(PACE).await;
    }
    Ok(json!({ "values": values, "partial": partial }))
}

// List the connected user's projects (paged) — the entry point for the project-first connect flow:
// the JS picks one, then jira_boards({ project }) lists that project's boards. A CORE
// PLATFORM endpoint (not the agile /board) — works over BOTH Basic and OAuth 3LO since
// read:jira-work covers /project/search on both. Thin transport: returns the raw combined
// `{ values, partial }`; the JS picks/filters. Logging wrapper (see jira_boards).
#[tauri::command]
pub async fn jira_projects(
    state: State<'_, JiraSession>,
    site: String,
) -> Result<Value, JiraFailure> {
    let r = jira_projects_impl(state, site).await;
    log::info!("{}", event_line("projects", &result_detail(&r)));
    r
}

async fn jira_projects_impl(
    state: State<'_, JiraSession>,
    site: String,
) -> Result<Value, JiraFailure> {
    if !valid_site(&site) {
        return Err(JiraFailure::InvalidSite);
    }
    let (auth, client, base, _) = resolve_session(&state, &site)?;
    let no_cancel = AtomicBool::new(false); // projects listing isn't user-cancellable
    let mut values: Vec<Value> = Vec::new();
    let mut start_at: u64 = 0;
    let mut seen_first_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut pages: u32 = 0;
    let mut partial = false;
    loop {
        let params: Vec<(&str, String)> = vec![
            ("startAt", start_at.to_string()),
            ("maxResults", "50".to_string()),
        ];
        let url =
            reqwest::Url::parse_with_params(&format!("{base}/rest/api/3/project/search"), &params)
                .map_err(|_| JiraFailure::BadUrl)?;
        let page = get_json(&client, url, &auth, "/project/search", &no_cancel).await?;
        let vals = page
            .get("values")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let n = vals.len() as u64;
        // Stall guard (mirrors jira_boards_impl): if a non-empty page's FIRST project id repeats
        // the previous page's, the startAt cursor isn't advancing — stop before appending the same
        // page until PROJECT_CAP. A stall is itself a truncation — never a silent all-projects claim.
        let first_id = vals
            .first()
            .and_then(|p| p.get("id"))
            .map(|v| v.to_string());
        if let Some(id) = &first_id {
            if !seen_first_ids.insert(id.clone()) {
                partial = true;
                break;
            }
        }
        values.extend(vals);
        pages += 1;
        // Standard platform pagination (startAt/maxResults/total/isLast) — startat_done handles it
        // as-is. PROJECT_CAP count cap and MAX_SEARCH_PAGES backstop mirrored in projects_step.
        match projects_step(
            startat_done(&parse_page_meta(&page), start_at, n),
            values.len(),
            pages,
        ) {
            BoardsStep::Done => break,
            BoardsStep::Truncated => {
                partial = true;
                break;
            }
            BoardsStep::Continue => {}
        }
        start_at += n;
        tokio::time::sleep(PACE).await;
    }
    Ok(json!({ "values": values, "partial": partial }))
}

// Fetch the TRUE workflow for a board: its ORDERED columns (incl. empty ones,
// each carrying status IDs only) plus the project's statuses (id → name +
// statusCategory, covering every status incl. those in empty columns). Returned
// raw together; the JS reshapes both into the seeded workflow definition.
// Logging wrapper (see jira_boards): logs ok / error-kind so a failed board-config pull is visible.
#[tauri::command]
pub async fn jira_board_config(
    state: State<'_, JiraSession>,
    site: String,
    board_id: u64,
    project: String,
) -> Result<Value, JiraFailure> {
    let r = jira_board_config_impl(state, site, board_id, project).await;
    log::info!("{}", event_line("board config", &result_detail(&r)));
    r
}

async fn jira_board_config_impl(
    state: State<'_, JiraSession>,
    site: String,
    board_id: u64,
    project: String,
) -> Result<Value, JiraFailure> {
    if !valid_site(&site) {
        return Err(JiraFailure::InvalidSite);
    }
    if !valid_project(&project) {
        return Err(JiraFailure::InvalidProject);
    }
    let (auth, client, base, _) = resolve_session(&state, &site)?;
    let no_cancel = AtomicBool::new(false); // board-config fetch isn't user-cancellable
    let cfg_url = reqwest::Url::parse(&format!(
        "{base}/rest/agile/1.0/board/{board_id}/configuration"
    ))
    .map_err(|_| JiraFailure::BadUrl)?;
    let configuration =
        get_json(&client, cfg_url, &auth, "/board/configuration", &no_cancel).await?;
    tokio::time::sleep(PACE).await;
    let st_url = reqwest::Url::parse(&format!("{base}/rest/api/3/project/{project}/statuses"))
        .map_err(|_| JiraFailure::BadUrl)?;
    let statuses = get_json(&client, st_url, &auth, "/project/statuses", &no_cancel).await?;
    Ok(json!({ "configuration": configuration, "statuses": statuses }))
}

// List the tenant's fields (id + name + untranslatedName + schema) so the JS can resolve the
// Flagged field's id BY NAME — its customfield id is tenant-specific, so a hardcoded id reads
// every issue as unflagged on a board where Flagged lives elsewhere. Thin transport: returns the
// raw /field array; the JS picks the Flagged id. /field is not paged (returns the full list).
#[tauri::command]
pub async fn jira_fields(
    state: State<'_, JiraSession>,
    site: String,
) -> Result<Value, JiraFailure> {
    if !valid_site(&site) {
        return Err(JiraFailure::InvalidSite);
    }
    let (auth, client, base, _) = resolve_session(&state, &site)?;
    let no_cancel = AtomicBool::new(false); // single quick GET, not user-cancellable
    let url = reqwest::Url::parse(&format!("{base}/rest/api/3/field"))
        .map_err(|_| JiraFailure::BadUrl)?;
    let r = get_json(&client, url, &auth, "/field", &no_cancel).await;
    log::info!("{}", event_line("fields", &result_detail(&r)));
    r
}

#[cfg(test)]
mod tests;
