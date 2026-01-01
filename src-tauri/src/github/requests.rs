use super::project::classify_project_response;
use super::rest_path::{self, RestPath};
use super::{
    github_instant_at, safe_positive, str_field, u64_field, valid_login, CiEvidence, GithubFailure,
    PullCtx, JS_SAFE_INTEGER,
};
use std::sync::atomic::Ordering;
use std::time::Duration;

use serde_json::{json, Value};

use crate::http::{parse_numeric_header, unique_header_value};
use crate::sync::lock_field;
use crate::time::now_ms;

// The two hosts this module reaches, and the paths on them: github.com issues codes and tokens
// at the two paths in `sign_in.rs`; api.github.com answers who-am-I, installations, rate status
// and repository CI evidence reads, and the Project and repository reads at one GraphQL path. The
// REST paths live in `rest_path`, the only builder of a REST read's path.
pub(super) const LOGIN_BASE: &str = "https://github.com";
pub(super) const API_BASE: &str = "https://api.github.com";
const USER_PATH: &str = "/user";
pub(super) const API_VERSION: &str = "2022-11-28";
pub(super) const USER_AGENT: &str = concat!("Flowgauge/", env!("CARGO_PKG_VERSION"));

pub(super) struct AuthenticatedUser {
    pub(super) login: String,
    pub(super) user_id: Option<String>,
}

// The who-am-i read: `GET /user`, classified.
fn classify_user_response(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &Value,
) -> Result<AuthenticatedUser, GithubFailure> {
    classify_status(status, headers)?;
    let login = str_field(body, "login").ok_or(GithubFailure::BadJson)?;
    if !valid_login(login) {
        return Err(GithubFailure::BadJson);
    }
    let user_id = u64_field(body, "id")
        .filter(|&id| id > 0)
        .map(|id| id.to_string());
    Ok(AuthenticatedUser {
        login: login.to_string(),
        user_id,
    })
}

// GitHub signals a primary limit with 403 or 429 and `x-ratelimit-remaining: 0` (with the reset
// epoch), and a secondary limit with 429 or 403 and `retry-after`. A duplicated header is read as
// absent (unique_header_value), so a spoofed pair cannot pick the friendlier value.
pub(super) fn rate_limit_kind(
    status: u16,
    headers: &reqwest::header::HeaderMap,
) -> Option<GithubFailure> {
    if status != 403 && status != 429 {
        return None;
    }
    let remaining = unique_header_value(headers, "x-ratelimit-remaining", parse_numeric_header);
    if remaining == Some(0) {
        return Some(GithubFailure::RateLimited {
            reset: unique_header_value(headers, "x-ratelimit-reset", parse_numeric_header),
            retry: None,
        });
    }
    let retry = unique_header_value(headers, "retry-after", parse_numeric_header);
    match (status, retry) {
        (_, Some(_)) | (429, None) => Some(GithubFailure::RateLimited { reset: None, retry }),
        _ => None,
    }
}

fn names_secondary_limit(message: &str) -> bool {
    message
        .to_ascii_lowercase()
        .contains("secondary rate limit")
}

// Whether a REST answer is a rate limit GitHub can be waited out of: the headers of a primary or
// secondary limit, or a 403 whose message names a secondary limit with no header to say so.
pub(super) fn is_rest_rate_limit(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    body: &Value,
) -> bool {
    rate_limit_kind(status, headers).is_some()
        || (status == 403 && str_field(body, "message").is_some_and(names_secondary_limit))
}

// Most times one request is sent again after a limit before the limit settles it as today.
pub(super) const RATE_LIMIT_RETRIES: u32 = 3;

// How long GitHub's rate limit guidance says to wait before sending again: `retry-after` when
// present, else until the spent primary allowance resets, else a minute that doubles with each
// earlier limit on the same request. A duplicated or non-numeric header reads as absent.
pub(super) fn rate_limit_wait(
    headers: &reqwest::header::HeaderMap,
    now_ms: u64,
    earlier: u32,
) -> Duration {
    if let Some(seconds) = unique_header_value(headers, "retry-after", parse_numeric_header) {
        return Duration::from_secs(seconds);
    }
    if unique_header_value(headers, "x-ratelimit-remaining", parse_numeric_header) == Some(0) {
        if let Some(reset) = unique_header_value(headers, "x-ratelimit-reset", parse_numeric_header)
        {
            return Duration::from_millis(reset.saturating_mul(1000).saturating_sub(now_ms));
        }
    }
    Duration::from_secs(60u64.saturating_mul(2u64.saturating_pow(earlier)))
}

// Every api.github.com answer's status, named by its kind. A rate limit is told apart from any
// other 403 by its headers, so it is checked first; 401 is GitHub's answer for a revoked or
// otherwise dead token; the remaining 403 says GitHub refused this token for a reason the card
// cannot name, so its copy promises nothing about permissions; any other refusal is named by its
// number.
pub(super) fn classify_status(
    status: u16,
    headers: &reqwest::header::HeaderMap,
) -> Result<(), GithubFailure> {
    if let Some(failure) = rate_limit_kind(status, headers) {
        return Err(failure);
    }
    match status {
        200 => Ok(()),
        401 => Err(GithubFailure::AuthRevoked),
        403 => Err(GithubFailure::Forbidden),
        _ => Err(GithubFailure::HttpStatus { status }),
    }
}

// POST one form to the login host and read the JSON answer. Network trouble and a non-JSON body
// are the two kinds a caller can see; the status travels with the body for classification.
pub(super) async fn post_login_form(
    client: &reqwest::Client,
    base: &str,
    path: &str,
    form: &[(&str, &str)],
) -> Result<(u16, Value), GithubFailure> {
    post_login_form_answered(client, base, path, form).await.1
}

// The form's answer beside the status GitHub sent, None only when the request got no answer, so a
// body that fails to read or parse never hides what GitHub said.
pub(super) async fn post_login_form_answered(
    client: &reqwest::Client,
    base: &str,
    path: &str,
    form: &[(&str, &str)],
) -> (Option<u16>, Result<(u16, Value), GithubFailure>) {
    let resp = match client
        .post(format!("{base}{path}"))
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .form(form)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => return (None, Err(GithubFailure::NetworkError)),
    };
    let status = resp.status().as_u16();
    let answer = async {
        let text = resp.text().await.map_err(|_| GithubFailure::NetworkError)?;
        let body = serde_json::from_str::<Value>(&text).map_err(|_| GithubFailure::BadJson)?;
        Ok((status, body))
    };
    (Some(status), answer.await)
}

pub(super) async fn fetch_authenticated_user(
    client: &reqwest::Client,
    api_base: &str,
    token: &str,
) -> Result<AuthenticatedUser, GithubFailure> {
    fetch_authenticated_user_answered(client, api_base, token)
        .await
        .1
}

// The authenticated user beside the status GitHub sent, None only when the request got no answer.
pub(super) async fn fetch_authenticated_user_answered(
    client: &reqwest::Client,
    api_base: &str,
    token: &str,
) -> (Option<u16>, Result<AuthenticatedUser, GithubFailure>) {
    let resp = match client
        .get(format!("{api_base}{USER_PATH}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("X-GitHub-Api-Version", API_VERSION)
        .bearer_auth(token)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => return (None, Err(GithubFailure::NetworkError)),
    };
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let answer = async {
        let text = resp.text().await.map_err(|_| GithubFailure::NetworkError)?;
        // A refusal carries a message body of its own shape; only a 200 needs to parse.
        let body = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        classify_user_response(status, &headers, &body)
    };
    (Some(status), answer.await)
}

const GRAPHQL_PATH: &str = "/graphql";

// House ceilings for one load's serial requests, separate from GitHub's primary allowances: the
// issue read of a selection, and the pull request review and change read that follows it.
pub(super) const REPOSITORY_REQUEST_CAP: u32 = 100;
pub(super) const ENGINEERING_REQUEST_CAP: u32 = 300;
// What one GraphQL request is debited: the issues query has at most 201 connections and the review
// query 101, each rounded up to two points.
pub(super) const GRAPHQL_REQUEST_POINTS: u64 = 2;

pub(super) struct RepositoryBudget {
    request_cap: u32,
    requests: u32,
    core_in_flight: u32,
    core: Option<PrimaryBudget>,
    graphql: Option<PrimaryBudget>,
    stop: Option<RepositoryStop>,
    pub(super) unfinished_details: std::collections::HashSet<String>,
    pub(super) unfinished_ci: std::collections::HashSet<String>,
}

impl RepositoryBudget {
    pub(super) fn new(request_cap: u32) -> Self {
        Self {
            request_cap,
            requests: 0,
            core_in_flight: 0,
            core: None,
            graphql: None,
            stop: None,
            unfinished_details: std::collections::HashSet::new(),
            unfinished_ci: std::collections::HashSet::new(),
        }
    }
}

#[derive(Clone)]
pub(super) struct RepositoryStop {
    pub(super) reason: &'static str,
    pub(super) reset: Option<String>,
    pub(super) retry_after_seconds: Option<u64>,
    pub(super) error: GithubFailure,
}

impl RepositoryStop {
    pub(super) fn ci_evidence(&self) -> CiEvidence {
        match (self.reason, &self.reset) {
            ("reserve" | "rate-limit", Some(reset)) => CiEvidence::BudgetExhausted {
                reset: reset.clone(),
            },
            ("request-cap", _) => CiEvidence::Capped,
            _ => CiEvidence::Unreadable,
        }
    }
}

pub(super) fn repository_reset(reset: u64) -> Option<String> {
    (reset > 0 && reset <= 253_402_300_799).then(|| github_instant_at((reset * 1000) as i64))
}

#[derive(Clone, Copy)]
pub(super) struct PrimaryBudget {
    pub(super) remaining: u64,
    pub(super) reset: u64,
}

impl PrimaryBudget {
    fn from_headers(headers: &reqwest::header::HeaderMap, resource: &str) -> Option<Self> {
        let actual_resource = unique_header_value(headers, "x-ratelimit-resource", |value| {
            Some(value.to_string())
        });
        if actual_resource.as_deref() != Some(resource) {
            return None;
        }
        let remaining = unique_header_value(headers, "x-ratelimit-remaining", parse_numeric_header)
            .filter(|n| *n <= JS_SAFE_INTEGER)?;
        let reset = unique_header_value(headers, "x-ratelimit-reset", parse_numeric_header)
            .filter(|n| repository_reset(*n).is_some())?;
        Some(Self { remaining, reset })
    }

    fn from_json(value: &Value) -> Result<Self, GithubFailure> {
        let remaining = value["remaining"]
            .as_u64()
            .filter(|n| *n <= JS_SAFE_INTEGER)
            .ok_or(GithubFailure::RepositoryBudgetUnreadable)?;
        let reset = safe_positive(&value["reset"])
            .filter(|reset| repository_reset(*reset).is_some())
            .ok_or(GithubFailure::RepositoryBudgetUnreadable)?;
        Ok(Self { remaining, reset })
    }
}

// GitHub's free rate status: what is left of the core and the GraphQL allowance, and when each
// comes back.
pub(super) async fn read_rate_limits(
    ctx: &PullCtx<'_>,
) -> Result<(PrimaryBudget, PrimaryBudget), GithubFailure> {
    let (status, headers, body) = rest_get(ctx, &rest_path::rate_limit()).await?;
    classify_status(status, &headers)?;
    let core = PrimaryBudget::from_json(&body["resources"]["core"])?;
    let graphql = PrimaryBudget::from_json(&body["resources"]["graphql"])?;
    Ok((core, graphql))
}

pub(super) async fn read_repository_budget(ctx: &PullCtx<'_>) -> Result<(), GithubFailure> {
    // Validate both body buckets, but the response headers already supplied authoritative core values.
    let (_, graphql) = read_rate_limits(ctx).await?;
    let mut budget = lock_field(
        ctx.repository_budget
            .as_ref()
            .expect("aggregate budget exists"),
    );
    budget.graphql = Some(graphql);
    Ok(())
}

pub(super) struct ProjectRecoveryBudget {
    pub(super) baseline: u64,
    pub(super) allowance: u64,
    pub(super) spent: u64,
    pub(super) latest: Option<PrimaryBudget>,
    // The loaded Project's creation, an actual instant in github_instant's shape: recovery never asks
    // about an event recorded before it.
    pub(super) project_created_at: String,
}

// A core request charged and not yet answered. Dropping is the one release, so an answer, an error,
// a cancel and a dropped lane future all free the reservation; the guard borrows the context, so no
// budget is moved on while one is alive.
pub(super) struct CoreInFlight<'a, 'c>(&'a PullCtx<'c>);

impl Drop for CoreInFlight<'_, '_> {
    fn drop(&mut self) {
        if let Some(budget) = &self.0.repository_budget {
            lock_field(budget).core_in_flight -= 1;
        }
    }
}

impl PullCtx<'_> {
    pub(super) fn charge_core_request(&self) -> Result<CoreInFlight<'_, '_>, GithubFailure> {
        self.charge_repository_request(false)?;
        if let Some(budget) = &self.repository_budget {
            lock_field(budget).core_in_flight += 1;
        }
        Ok(CoreInFlight(self))
    }

    pub(super) fn repository_stop(&self) -> Option<RepositoryStop> {
        self.repository_budget
            .as_ref()
            .and_then(|budget| lock_field(budget).stop.clone())
    }

    pub(super) fn charge_repository_request(&self, graphql: bool) -> Result<(), GithubFailure> {
        let Some(budget) = &self.repository_budget else {
            return Ok(());
        };
        let mut budget = lock_field(budget);
        if let Some(stop) = &budget.stop {
            return Err(stop.error);
        }
        let stop = if budget.requests == budget.request_cap {
            Some(RepositoryStop {
                reason: "request-cap",
                reset: None,
                retry_after_seconds: None,
                error: GithubFailure::RepositoryReadCap,
            })
        } else if budget.requests != 0 {
            let primary = if graphql {
                &mut budget.graphql
            } else {
                &mut budget.core
            };
            match primary {
                Some(primary) => {
                    let cost = if graphql { GRAPHQL_REQUEST_POINTS } else { 1 };
                    if primary.remaining < REST_RESERVE + cost {
                        Some(RepositoryStop {
                            reason: "reserve",
                            reset: repository_reset(primary.reset),
                            retry_after_seconds: None,
                            error: GithubFailure::RateLimited {
                                reset: Some(primary.reset),
                                retry: None,
                            },
                        })
                    } else {
                        primary.remaining -= cost;
                        None
                    }
                }
                None => Some(RepositoryStop {
                    reason: "budget-unreadable",
                    reset: None,
                    retry_after_seconds: None,
                    error: GithubFailure::RepositoryBudgetUnreadable,
                }),
            }
        } else {
            None
        };
        if let Some(stop) = stop {
            let error = stop.error;
            budget.stop = Some(stop);
            return Err(error);
        }
        budget.requests += 1;
        Ok(())
    }

    pub(super) fn refresh_repository_budget(
        &self,
        graphql: bool,
        status: u16,
        headers: &reqwest::header::HeaderMap,
        body: &Value,
    ) -> Result<(), GithubFailure> {
        let Some(budget) = &self.repository_budget else {
            return Ok(());
        };
        let rate = rate_limit_kind(status, headers).or_else(|| {
            ((status == 403 && str_field(body, "message").is_some_and(names_secondary_limit))
                || (graphql
                    && status == 200
                    && body["errors"].as_array().is_some_and(|errors| {
                        errors.iter().any(|error| {
                            str_field(error, "type") == Some("RATE_LIMITED")
                                || str_field(error, "message").is_some_and(names_secondary_limit)
                        })
                    })))
            .then(|| rate_limit_detail(headers))
        });
        if let Some(error) = rate {
            lock_field(budget).stop = Some(RepositoryStop {
                reason: "rate-limit",
                error,
                reset: unique_header_value(headers, "x-ratelimit-reset", parse_numeric_header)
                    .and_then(repository_reset),
                retry_after_seconds: unique_header_value(
                    headers,
                    "retry-after",
                    parse_numeric_header,
                )
                .filter(|seconds| *seconds <= JS_SAFE_INTEGER),
            });
            return Err(error);
        }
        if status == 401 {
            return Err(GithubFailure::AuthRevoked);
        }
        let primary =
            PrimaryBudget::from_headers(headers, if graphql { "graphql" } else { "core" });
        let mut budget = lock_field(budget);
        let Some(primary) = primary else {
            // Refusals keep their diagnosis when no authoritative balance can be read.
            if status != 200
                || (graphql
                    && body.get("errors").is_some()
                    && classify_project_response(status, headers, body).is_err())
            {
                return Ok(());
            }
            budget.stop = Some(RepositoryStop {
                reason: "budget-unreadable",
                reset: None,
                retry_after_seconds: None,
                error: GithubFailure::RepositoryBudgetUnreadable,
            });
            return Err(GithubFailure::RepositoryBudgetUnreadable);
        };
        let primary = if graphql {
            primary
        } else {
            // Core answers may overlap and be served in either order, so one never raises the
            // balance within its window and never counts the requests still in flight.
            let offered = primary
                .remaining
                .saturating_sub(u64::from(budget.core_in_flight));
            match budget.core {
                Some(stored) if stored.reset > primary.reset => stored,
                Some(stored) if stored.reset == primary.reset => PrimaryBudget {
                    remaining: stored.remaining.min(offered),
                    ..primary
                },
                _ => PrimaryBudget {
                    remaining: offered,
                    ..primary
                },
            }
        };
        // The answer itself is retained; only the next transport is refused.
        if primary.remaining < REST_RESERVE {
            budget.stop = Some(RepositoryStop {
                reason: "reserve",
                reset: repository_reset(primary.reset),
                retry_after_seconds: None,
                error: GithubFailure::RateLimited {
                    reset: Some(primary.reset),
                    retry: None,
                },
            });
        }
        if graphql {
            budget.graphql = Some(primary);
        } else {
            budget.core = Some(primary);
        }
        Ok(())
    }
}

// The reset GitHub named, else the wait it named, else neither.
pub(super) fn rate_limit_detail(headers: &reqwest::header::HeaderMap) -> GithubFailure {
    match unique_header_value(headers, "x-ratelimit-reset", parse_numeric_header) {
        Some(reset) => GithubFailure::RateLimited {
            reset: Some(reset),
            retry: None,
        },
        None => GithubFailure::RateLimited {
            reset: None,
            retry: unique_header_value(headers, "retry-after", parse_numeric_header),
        },
    }
}

// The Project and repository GraphQL reads use the fixed endpoint built from API_BASE, with the
// query and its variables in the body. The guard runs on both sides of the await, so a cancel is
// honoured whether it lands before GitHub answered or after. The headers come back beside the
// data because the budget check reads its reset instant from them.
pub(super) async fn post_project_query(
    ctx: &PullCtx<'_>,
    query: &str,
    variables: &Value,
) -> Result<(Value, reqwest::header::HeaderMap), GithubFailure> {
    let (status, headers, body) = post_github_query_response(ctx, query, variables).await?;
    let data = classify_project_response(status, &headers, &body)?;
    Ok((data, headers))
}

pub(super) async fn post_github_query_response(
    ctx: &PullCtx<'_>,
    query: &str,
    variables: &Value,
) -> Result<(u16, reqwest::header::HeaderMap, Value), GithubFailure> {
    ctx.guard()?;
    ctx.charge_repository_request(true)?;
    ctx.requests.fetch_add(1, Ordering::SeqCst);
    let api_base = ctx.api_base;
    let resp = ctx
        .client
        .post(format!("{api_base}{GRAPHQL_PATH}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("X-GitHub-Api-Version", API_VERSION)
        .bearer_auth(&ctx.token)
        .json(&json!({ "query": query, "variables": variables }))
        .send()
        .await
        .map_err(|_| GithubFailure::NetworkError)?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let text = resp.text().await.map_err(|_| GithubFailure::NetworkError)?;
    // A refusal carries a body of its own shape; only an answer needs to parse.
    let body = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    ctx.guard()?;
    ctx.refresh_repository_budget(true, status, &headers, &body)?;
    Ok((status, headers, body))
}

// The one route for a REST read: API_BASE joined to a path the caller built from a path constant,
// guarded on both sides of the await like post_project_query. The aggregate budget classifies
// terminal stops first; other statuses and headers reach the caller beside the body.
pub(super) async fn rest_get(
    ctx: &PullCtx<'_>,
    path: &RestPath,
) -> Result<(u16, reqwest::header::HeaderMap, Value), GithubFailure> {
    let (status, headers, body) = rest_send(ctx, path).await?;
    ctx.refresh_repository_budget(false, status, &headers, &body)?;
    Ok((status, headers, body))
}

// One REST request, charged and counted, and its answer as GitHub gave it: the aggregate budget has
// not yet read it. The CI reads take it before the budget so a rate limit can be waited out and the
// request sent again; every other read goes through rest_get.
pub(super) async fn rest_send(
    ctx: &PullCtx<'_>,
    path: &RestPath,
) -> Result<(u16, reqwest::header::HeaderMap, Value), GithubFailure> {
    ctx.guard()?;
    let _in_flight = ctx.charge_core_request()?;
    ctx.requests.fetch_add(1, Ordering::SeqCst);
    let api_base = ctx.api_base;
    let resp = ctx
        .client
        .get(format!("{api_base}{path}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header("X-GitHub-Api-Version", API_VERSION)
        .bearer_auth(&ctx.token)
        .send()
        .await
        .map_err(|_| GithubFailure::NetworkError)?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let text = resp.text().await.map_err(|_| GithubFailure::NetworkError)?;
    // A refusal carries a body of its own shape; only an answer needs to parse.
    let body = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    ctx.guard()?;
    Ok((status, headers, body))
}

// GitHub's Link header names the next page when one exists. Only that presence is read: the next
// request is built from the constants and the page number, never from the URL GitHub supplies.
pub(super) fn has_next_page(headers: &reqwest::header::HeaderMap) -> bool {
    headers
        .get_all(reqwest::header::LINK)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .any(|link| {
            link.split(';')
                .skip(1)
                .any(|param| param.trim() == "rel=\"next\"")
        })
}

pub(super) fn project_budget_error(reset: Option<u64>) -> GithubFailure {
    GithubFailure::ProjectReadBudget {
        reset: reset.filter(|reset| repository_reset(*reset).is_some()),
    }
}

pub(super) fn admit_project_recovery(
    ctx: &PullCtx<'_>,
    headers: &reqwest::header::HeaderMap,
    candidates: u64,
) -> Result<(), GithubFailure> {
    let primary = PrimaryBudget::from_headers(headers, "graphql").ok_or(GithubFailure::BadPage)?;
    let mut budget = lock_field(
        ctx.project_recovery
            .as_ref()
            .ok_or(GithubFailure::BadPage)?,
    );
    if candidates > budget.allowance - budget.spent
        || primary.remaining < budget.baseline + candidates
    {
        return Err(project_budget_error(Some(primary.reset)));
    }
    budget.latest = Some(primary);
    Ok(())
}

pub(super) fn debit_project_recovery(
    ctx: &PullCtx<'_>,
    headers: &reqwest::header::HeaderMap,
    reply: &Value,
) -> Result<(), GithubFailure> {
    let primary = PrimaryBudget::from_headers(headers, "graphql").ok_or(GithubFailure::BadPage)?;
    let mut budget = lock_field(
        ctx.project_recovery
            .as_ref()
            .ok_or(GithubFailure::BadPage)?,
    );
    let cost = reply["data"]["rateLimit"]["cost"]
        .as_u64()
        .filter(|cost| (1..=i32::MAX as u64).contains(cost))
        .ok_or(GithubFailure::BadPage)?;
    if cost > budget.allowance - budget.spent || primary.remaining < budget.baseline {
        return Err(project_budget_error(Some(primary.reset)));
    }
    budget.spent += cost;
    budget.latest = Some(primary);
    Ok(())
}

// The REST requests the CI evidence leaves the hour's budget: an answer reporting fewer remaining
// stops the CI reads after it, as a rate limit does.
pub(super) const REST_RESERVE: u64 = 50;

// When GitHub's REST budget comes back, in `github_instant`'s shape: the reset GitHub named, else
// now plus the wait it named, else now plus the minute GitHub's guide says to wait when neither
// header says.
pub(super) fn budget_reset(headers: &reqwest::header::HeaderMap) -> String {
    // 9999-12-31T23:59:59Z: a later reset has no instant of that shape.
    const LAST_INSTANT_MS: u64 = 253_402_300_799_000;
    let reset_ms = match unique_header_value(headers, "x-ratelimit-reset", parse_numeric_header) {
        Some(reset) => reset.saturating_mul(1000),
        None => {
            let wait =
                unique_header_value(headers, "retry-after", parse_numeric_header).unwrap_or(60);
            u64::try_from(now_ms())
                .unwrap_or(0)
                .saturating_add(wait.saturating_mul(1000))
        }
    };
    github_instant_at(reset_ms.min(LAST_INSTANT_MS) as i64)
}

#[cfg(test)]
mod tests;
