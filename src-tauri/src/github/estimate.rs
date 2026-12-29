// The estimate step of a repository load. Before a load reads anything, the probe reads the
// selection's inventory, one GraphQL query of each repository's issue, closed issue and merged pull
// request counts, and GitHub's free rate status, and answers the time and allowance range a load of that
// size could take. It takes no pull slot, so a load still reading stays current. A count it cannot
// read fails the estimate by name: no size ever stands in for one.
//
// The range is fixed measured per-request times multiplied by the requests each stage of a load
// sends, worked out from the same batch, page and cap constants the load itself uses, so a change
// to any of them moves the estimate with it.

use std::sync::atomic::Ordering;

use serde::Serialize;
use serde_json::json;

use super::checks::COMMITS_PAGES;
use super::engineering::{
    CHANGE_LIST_PAGES, DEPLOYMENT_STATUSES_BATCH, ENGINEERING_PULLS_PAGES,
    ENGINEERING_PULLS_PER_PAGE, TRACED_COMMIT_READS,
};
use super::repository::{
    classify_repository_merged_response, read_installation_repositories, REPOSITORY_MERGED_PAGES,
    REPOSITORY_MERGED_PULLS_BATCH,
};
use super::requests::{read_rate_limits, PrimaryBudget, GRAPHQL_REQUEST_POINTS};
use super::{
    begin_estimate, post_github_query_response, repository_refs_valid, settle_project_fetch,
    str_field, GithubFailure, GithubRepositoriesFailure, GithubRepositoryChoice,
    GithubRepositoryRef, GithubSession, PullCtx, CLOSING_PRS_READ, ENGINEERING_REQUEST_CAP,
    INSTALLATIONS_PAGE_CAP, JS_SAFE_INTEGER, REPOSITORY_REQUEST_CAP,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
struct Range {
    low: u64,
    high: u64,
}

impl Range {
    fn at(self, end: End) -> u64 {
        match end {
            End::Low => self.low,
            End::High => self.high,
        }
    }
}

#[derive(Clone, Copy)]
enum End {
    Low,
    High,
}

// Milliseconds a request takes, and the CI requests a merged pull request costs, fixed and never
// learned from history. Each covers every measurement in the recorded evidence: three loads of
// a real repository in a debug desktop build after its batch change (warm 1, warm 2
// and cold) and the CI stage of the cold load before it. A CI verdict saved by an earlier load
// costs no request, which is the low end's zero.
const ISSUE_PAGE_MS: Range = Range {
    low: 1_860,
    high: 1_940,
};
const REST_MS: Range = Range {
    low: 380,
    high: 430,
};
const MERGED_MS: Range = Range {
    low: 2_530,
    high: 2_920,
};
const ENGINEERING_MS: Range = Range {
    low: 1_110,
    high: 1_310,
};
const CI_REQUESTS_PER_PULL_HUNDREDTHS: Range = Range { low: 0, high: 583 };

// A load is big, and the person is asked before it starts, when it could take this long or could
// use 1 / BIG_ALLOWANCE_DIVISOR or more of what GitHub has left of either allowance.
const BIG_LOAD_SECONDS: u64 = 600;
const BIG_ALLOWANCE_DIVISOR: u64 = 2;

// The issue and merged pull request queries and every REST list ask for a hundred a page.
const PAGE: u64 = 100;

// GraphQL debits at least a point a request; the load's own budget charges the high end's debit.
const GRAPHQL_POINTS: Range = Range {
    low: 1,
    high: GRAPHQL_REQUEST_POINTS,
};

// Each repository's id, beside how many issues, closed issues and merged pull requests it holds.
// `first:1` keeps the cost at one to three points whatever the selection holds.
const REPOSITORY_SIZES_QUERY: &str = "query($ids:[ID!]!){ nodes(ids:$ids){ ... on Repository{ id \
  issues(first:1,states:[OPEN,CLOSED]){ totalCount } closedIssues: issues(first:1,states:[CLOSED]){ totalCount } \
  pullRequests(first:1,states:[MERGED]){ totalCount } } } }";

// What one repository holds, as the probe counted it.
#[derive(Clone, Copy)]
struct RepositorySize {
    issues: u64,
    closed: u64,
    merged: u64,
}

// One stage's requests at one end of the range: the REST ones the core allowance is charged for and
// the GraphQL ones, and the time they take. `sent`, every request the stage sends, is read by the
// tests alone.
struct Stage {
    #[cfg(test)]
    sent: u64,
    core: u64,
    graphql: u64,
    ms: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Allowance {
    low: u64,
    high: u64,
    remaining: u64,
    reset: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRepositoryEstimate {
    issues: u64,
    merged_pull_requests: u64,
    repositories: u64,
    probe_requests: u64,
    // The requests a combined load spends of its cap before any issue is shown.
    stage_one_requests: u64,
    fits: bool,
    big: bool,
    first_seconds: Range,
    seconds: Range,
    core: Allowance,
    graphql: Allowance,
}

fn pages(count: u64, per_page: u64) -> u64 {
    count.div_ceil(per_page).max(1)
}

fn combined(sizes: &[RepositorySize]) -> bool {
    sizes.len() >= 2
}

// A combined load's free rate read, the inventory pages and every issue page: the requests the
// combined cap must hold before the first figures can show.
fn stage_one_requests(sizes: &[RepositorySize], inventory_pages: u64) -> u64 {
    u64::from(combined(sizes))
        + inventory_pages
        + sizes
            .iter()
            .map(|size| pages(size.issues, PAGE))
            .sum::<u64>()
}

// What a load of these sizes sends at one end of the range, stage by stage in load order: stage
// one, the merged read, the engineering flow read and the CI read. A combined load's stage one,
// merged and CI reads share REPOSITORY_REQUEST_CAP, so what follows stage one's issues is clipped
// to what the cap leaves; the engineering flow read keeps its own cap.
fn load_stages(sizes: &[RepositorySize], inventory_pages: u64, end: End) -> [Stage; 4] {
    let issue_pages: u64 = sizes.iter().map(|size| pages(size.issues, PAGE)).sum();
    let issues: u64 = sizes.iter().map(|size| size.issues).sum();
    let closed: u64 = sizes.iter().map(|size| size.closed).sum();
    let merged: u64 = sizes.iter().map(|size| size.merged).sum();
    // The merged pull requests that close a read issue, counted as at least one per closed issue
    // since pull requests from other repositories close issues too, and at most as many as the
    // issues' closing lists hold. An issue closed by more than one pull request from outside the
    // selection is still counted once.
    let closing = merged
        .max(closed)
        .min(CLOSING_PRS_READ.saturating_mul(issues));
    let (permission_pages, detail_batches) = match end {
        End::Low => (1, 0),
        End::High => (
            u64::from(INSTALLATIONS_PAGE_CAP),
            closing.div_ceil(REPOSITORY_MERGED_PULLS_BATCH as u64),
        ),
    };
    let merged_pages: u64 = sizes
        .iter()
        .map(|size| pages(size.merged, PAGE).min(u64::from(REPOSITORY_MERGED_PAGES)))
        .sum();
    // The inventory has no merge dates. The upper estimate allows every closing pull request
    // to fall within the 30-day CI window.
    let ci = closing
        .saturating_mul(CI_REQUESTS_PER_PULL_HUNDREDTHS.at(end))
        .div_ceil(100);

    let mut left = if combined(sizes) {
        u64::from(REPOSITORY_REQUEST_CAP).saturating_sub(stage_one_requests(sizes, inventory_pages))
    } else {
        u64::MAX
    };
    let mut take = |requests: u64| {
        let taken = requests.min(left);
        left -= taken;
        taken
    };
    let stage_one_rest = u64::from(combined(sizes)) + inventory_pages + take(permission_pages);
    let merged_graphql = take(merged_pages) + take(detail_batches);
    let ci = take(ci);

    let at = |coefficient: Range, requests: u64| requests.saturating_mul(coefficient.at(end));
    [
        Stage {
            #[cfg(test)]
            sent: stage_one_rest + issue_pages,
            core: stage_one_rest - u64::from(combined(sizes)),
            graphql: issue_pages,
            ms: at(REST_MS, stage_one_rest).saturating_add(at(ISSUE_PAGE_MS, issue_pages)),
        },
        Stage {
            #[cfg(test)]
            sent: merged_graphql,
            core: 0,
            graphql: merged_graphql,
            ms: at(MERGED_MS, merged_graphql),
        },
        engineering_stage(sizes, inventory_pages, end),
        Stage {
            #[cfg(test)]
            sent: ci,
            core: ci,
            graphql: 0,
            ms: at(REST_MS, ci),
        },
    ]
}

// The engineering flow read: its free rate read, the inventory, then the permissions' installation
// pages and, per repository, the pull request pages, the deployment and closed pull request lists,
// the deployment status batches and the traced pull requests' commit lists. The low end reads one
// installation page and the pull request pages alone.
fn engineering_stage(sizes: &[RepositorySize], inventory_pages: u64, end: End) -> Stage {
    let pull_pages = |size: &RepositorySize| {
        pages(size.merged, ENGINEERING_PULLS_PER_PAGE as u64)
            .min(u64::from(ENGINEERING_PULLS_PAGES))
    };
    let (core, graphql) = match end {
        End::Low => (
            inventory_pages + 1,
            sizes.iter().map(pull_pages).sum::<u64>(),
        ),
        End::High => {
            let list_pages = u64::from(CHANGE_LIST_PAGES);
            let status_batches = (list_pages * PAGE).div_ceil(DEPLOYMENT_STATUSES_BATCH as u64);
            let graphql =
                sizes.len() as u64 * (u64::from(ENGINEERING_PULLS_PAGES) + status_batches);
            let core = inventory_pages
                + u64::from(INSTALLATIONS_PAGE_CAP)
                + sizes
                    .iter()
                    .map(|size| {
                        2 * list_pages
                            + u64::from(COMMITS_PAGES) * size.merged.min(TRACED_COMMIT_READS as u64)
                    })
                    .sum::<u64>();
            (core, graphql)
        }
    };
    // The cap bounds every end, so a large inventory cannot lift the low end above the high.
    let sent = (1 + core + graphql).min(u64::from(ENGINEERING_REQUEST_CAP));
    Stage {
        #[cfg(test)]
        sent,
        core: core.min(sent - 1),
        graphql: graphql.min(sent - 1),
        ms: sent.saturating_mul(ENGINEERING_MS.at(end)),
    }
}

fn estimate(
    sizes: &[RepositorySize],
    inventory_pages: u64,
    probe_requests: u64,
    core: &PrimaryBudget,
    graphql: &PrimaryBudget,
) -> GithubRepositoryEstimate {
    let [low, high] = [End::Low, End::High].map(|end| load_stages(sizes, inventory_pages, end));
    let ms = |stages: &[Stage; 4]| {
        stages
            .iter()
            .fold(0, |total: u64, stage| total.saturating_add(stage.ms))
    };
    let seconds = |low_ms: u64, high_ms: u64| Range {
        low: low_ms / 1000,
        high: high_ms.div_ceil(1000),
    };
    let sum = |stages: &[Stage; 4], pool: fn(&Stage) -> u64| stages.iter().map(pool).sum::<u64>();
    let core_range = Range {
        low: sum(&low, |stage| stage.core),
        high: sum(&high, |stage| stage.core),
    };
    let points = Range {
        low: sum(&low, |stage| stage.graphql) * GRAPHQL_POINTS.low,
        high: sum(&high, |stage| stage.graphql) * GRAPHQL_POINTS.high,
    };
    let stage_one_requests = stage_one_requests(sizes, inventory_pages);
    let fits = !combined(sizes) || stage_one_requests <= u64::from(REPOSITORY_REQUEST_CAP);
    let seconds_range = seconds(ms(&low), ms(&high));
    let big = !fits
        || seconds_range.high >= BIG_LOAD_SECONDS
        || core_range.high.saturating_mul(BIG_ALLOWANCE_DIVISOR) >= core.remaining
        || points.high.saturating_mul(BIG_ALLOWANCE_DIVISOR) >= graphql.remaining;
    GithubRepositoryEstimate {
        issues: sizes.iter().map(|size| size.issues).sum(),
        merged_pull_requests: sizes.iter().map(|size| size.merged).sum(),
        repositories: sizes.len() as u64,
        probe_requests,
        stage_one_requests,
        fits,
        big,
        first_seconds: seconds(low[0].ms, high[0].ms),
        seconds: seconds_range,
        core: Allowance {
            low: core_range.low,
            high: core_range.high,
            remaining: core.remaining,
            reset: core.reset,
        },
        graphql: Allowance {
            low: points.low,
            high: points.high,
            remaining: graphql.remaining,
            reset: graphql.reset,
        },
    }
}

pub(super) async fn estimate_fetch_impl(
    client: &reqwest::Client,
    api_base: &str,
    state: &GithubSession,
    repositories: &[GithubRepositoryRef],
) -> Result<GithubRepositoryEstimate, GithubRepositoriesFailure> {
    if !(1..=100).contains(&repositories.len()) || !repository_refs_valid(repositories) {
        return Err(GithubFailure::BadRepositoryRef.into());
    }
    let ctx = begin_estimate(client, api_base, state).await?;
    let result = match estimate_walk(&ctx, repositories).await {
        Err(failure) => settle_project_fetch(state, ctx.epoch, &ctx.token, Err(failure.failure))
            .map_err(|_| failure),
        estimate => estimate,
    };
    ctx.log_read(
        "repository_estimate",
        result.as_ref().err().map(|failure| &failure.failure),
    );
    result
}

// Each installation's inventory once, in the order the selection first names it, then the sizes,
// then the rate status last, so what it reports left already counts what the probe spent.
async fn estimate_walk(
    ctx: &PullCtx<'_>,
    repositories: &[GithubRepositoryRef],
) -> Result<GithubRepositoryEstimate, GithubRepositoriesFailure> {
    let mut inventories: std::collections::HashMap<u64, Vec<GithubRepositoryChoice>> =
        std::collections::HashMap::new();
    let mut inventory_pages = 0;
    for (index, repository) in repositories.iter().enumerate() {
        let at = |failure| GithubRepositoriesFailure {
            repository_index: Some(index),
            failure,
        };
        if let std::collections::hash_map::Entry::Vacant(entry) =
            inventories.entry(repository.installation_id)
        {
            let inventory = read_installation_repositories(ctx, repository.installation_id)
                .await
                .map_err(at)?;
            inventory_pages += pages(inventory.len() as u64, PAGE);
            entry.insert(inventory);
        }
        let choice = inventories[&repository.installation_id]
            .iter()
            .find(|choice| choice.id == repository.repository_id)
            .ok_or(at(GithubFailure::RepositoryUnreadable))?;
        if !choice.has_issues {
            return Err(at(GithubFailure::RepositoryIssuesDisabled));
        }
    }
    let sizes = read_repository_sizes(ctx, repositories).await?;
    let (core, graphql) = read_rate_limits(ctx).await?;
    ctx.guard()?;
    Ok(estimate(
        &sizes,
        inventory_pages,
        ctx.requests.load(Ordering::SeqCst),
        &core,
        &graphql,
    ))
}

// One node per repository asked for, in the order asked. A count that is missing, not a whole
// number or past what the page can hold exactly refuses the estimate; it never counts as none.
async fn read_repository_sizes(
    ctx: &PullCtx<'_>,
    repositories: &[GithubRepositoryRef],
) -> Result<Vec<RepositorySize>, GithubRepositoriesFailure> {
    let ids: Vec<&str> = repositories
        .iter()
        .map(|repository| repository.repository_id.as_str())
        .collect();
    let (status, headers, body) =
        post_github_query_response(ctx, REPOSITORY_SIZES_QUERY, &json!({ "ids": ids })).await?;
    let data = classify_repository_merged_response(status, &headers, &body)?
        .ok_or(GithubFailure::RepositoryUnreadable)?;
    let nodes = data["nodes"]
        .as_array()
        .filter(|nodes| nodes.len() == repositories.len())
        .ok_or(GithubFailure::BadPage)?;
    nodes
        .iter()
        .zip(repositories)
        .enumerate()
        .map(|(index, (node, repository))| {
            let at = |failure| GithubRepositoriesFailure {
                repository_index: Some(index),
                failure,
            };
            if node.is_null() {
                return Err(at(GithubFailure::RepositoryUnreadable));
            }
            if str_field(node, "id") != Some(repository.repository_id.as_str()) {
                return Err(at(GithubFailure::BadPage));
            }
            let count = |connection: &str| {
                node[connection]["totalCount"]
                    .as_u64()
                    .filter(|count| *count <= JS_SAFE_INTEGER)
                    .ok_or(at(GithubFailure::BadPage))
            };
            Ok(RepositorySize {
                issues: count("issues")?,
                closed: count("closedIssues")?,
                merged: count("pullRequests")?,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests;
