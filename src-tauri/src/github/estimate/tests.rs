use super::*;
use crate::github::begin_pull;
use crate::github::test_support::{
    aggregate_rate_answer, client, connected_session, request_body, request_lines, serve_in_order,
    RESET_S,
};
use crate::sync::lock_field;
use crate::test_support::json_response;
use serde_json::{json, Value};
use std::time::SystemTime;

fn budget(remaining: u64) -> PrimaryBudget {
    PrimaryBudget {
        remaining,
        reset: RESET_S,
    }
}

fn answer(sizes: &[RepositorySize], core: u64, graphql: u64) -> Value {
    serde_json::to_value(estimate(sizes, 1, 3, &budget(core), &budget(graphql))).unwrap()
}

// Requests and milliseconds per stage, in load order, at one end of the range.
fn ledger(sizes: &[RepositorySize], end: End) -> Vec<(u64, u64)> {
    load_stages(sizes, 1, end)
        .iter()
        .map(|stage| (stage.sent, stage.ms))
        .collect()
}

fn assert_inside(label: &str, measured_ms: u64, requests: u64, coefficient: Range) {
    let (low, high) = (requests * coefficient.low, requests * coefficient.high);
    assert!(
        (low..=high).contains(&measured_ms),
        "{label}: {measured_ms} ms is outside {low} to {high} ms for {requests} requests"
    );
}

// A made-up large repository in an installation of at most a hundred repositories. Fewer closed
// issues than merged pull requests leave the worked figure as the merged count made it.
const LARGE: RepositorySize = RepositorySize {
    issues: 1_200,
    merged: 1_110,
    closed: 1_090,
};
const SMALL: RepositorySize = RepositorySize {
    issues: 40,
    merged: 20,
    closed: 10,
};

#[test]
fn measured_loads_fall_inside_the_per_request_coefficients() {
    // The recorded evidence: issues, merged pull request details, engineering
    // flow and CI, each as milliseconds, and the CI stage's requests.
    for (label, issues_ms, merged_ms, engineering_ms, ci_ms, ci_requests) in [
        ("after warm 1", 23_426, 101_287, 16_394, 44_198, 104),
        ("after warm 2", 23_979, 105_163, 14_450, 43_259, 104),
        ("after cold", 23_263, 116_664, 16_964, 1_733_548, 4_285),
    ] {
        // Stage one's 14 requests: the inventory page and the permissions' installation page,
        // then 12 issue pages.
        let (low, high) = (
            2 * REST_MS.low + 12 * ISSUE_PAGE_MS.low,
            2 * REST_MS.high + 12 * ISSUE_PAGE_MS.high,
        );
        assert!(
            (low..=high).contains(&issues_ms),
            "{label} issues: {issues_ms} ms is outside {low} to {high} ms"
        );
        assert_inside(&format!("{label} merged"), merged_ms, 40, MERGED_MS);
        assert_inside(
            &format!("{label} engineering"),
            engineering_ms,
            13,
            ENGINEERING_MS,
        );
        assert_inside(&format!("{label} ci"), ci_ms, ci_requests, REST_MS);
    }
    // The cold load before the batch change, whose CI stage the change left alone.
    assert_inside("before cold ci", 1_667_110, 4_278, REST_MS);
    // Each cold CI stage's requests against the pull requests its CI read covered.
    for (requests, pulls) in [(4_285, 736), (4_278, 737)] {
        let high = (pulls * CI_REQUESTS_PER_PULL_HUNDREDTHS.high).div_ceil(100);
        assert!(
            requests <= high,
            "{requests} CI requests for {pulls} pull requests exceed {high}"
        );
    }
}

#[test]
fn a_large_repository_estimate_is_the_worked_figure() {
    let sizes = [LARGE];
    // Worked figures: stage one, merged, engineering flow and CI.
    assert_eq!(
        ledger(&sizes, End::Low),
        vec![(14, 23_080), (10, 25_300), (7, 7_770), (0, 0)]
    );
    assert_eq!(
        ledger(&sizes, End::High),
        vec![
            (23, 28_010),
            (55, 160_600),
            (300, 393_000),
            (6_472, 2_782_960)
        ]
    );
    let estimate = answer(&sizes, 5_000, 5_000);
    assert_eq!(
        estimate,
        json!({
            "issues": 1_200, "mergedPullRequests": 1_110, "repositories": 1, "probeRequests": 3,
            "stageOneRequests": 13, "fits": true, "big": true,
            "firstSeconds": {"low": 23, "high": 29},
            "seconds": {"low": 56, "high": 3_365},
            "core": {"low": 4, "high": 6_782, "remaining": 5_000, "reset": RESET_S},
            "graphql": {"low": 26, "high": 154, "remaining": 5_000, "reset": RESET_S},
        })
    );
    // Every measured stage's requests and every measured whole load fall inside.
    let [low, high] = [End::Low, End::High].map(|end| load_stages(&sizes, 1, end));
    for (stage, measured) in [(0, 14), (1, 40), (2, 13), (3, 104), (3, 4_285)] {
        assert!((low[stage].sent..=high[stage].sent).contains(&measured));
    }
    for seconds in [185, 187, 1_891] {
        assert!((56..=3_365).contains(&seconds));
    }
}

#[test]
fn big_follows_the_time_line_and_half_the_remaining_allowance() {
    // 40 issues and 20 merged pull requests: 9 to 179 s, core 4 to 205, points 3 to 26.
    let small = answer(&[SMALL], 5_000, 5_000);
    assert_eq!(small["seconds"], json!({"low": 9, "high": 179}));
    assert_eq!(small["core"]["high"], 205);
    assert_eq!(small["graphql"]["low"], 3);
    assert_eq!(small["graphql"]["high"], 26);
    assert_eq!(small["big"], false);
    // Twice the high end reaching what is left makes it big, in either allowance.
    assert_eq!(answer(&[SMALL], 410, 5_000)["big"], true);
    assert_eq!(answer(&[SMALL], 411, 5_000)["big"], false);
    assert_eq!(answer(&[SMALL], 5_000, 52)["big"], true);
    assert_eq!(answer(&[SMALL], 5_000, 53)["big"], false);
    // 701 issues and 82 merged pull requests: stage one 11 REST and 8 issue pages, 20,250 ms;
    // merged 1 page and 4 batches, 14,600 ms; engineering 274 requests, 358,940 ms; CI 479
    // requests, 205,970 ms. 599,760 ms is 600 s at the high end, and 700 issues 598 s.
    let at_line = RepositorySize {
        issues: 701,
        merged: 82,
        closed: 50,
    };
    let under_line = RepositorySize {
        issues: 700,
        ..at_line
    };
    assert_eq!(answer(&[at_line], 5_000, 5_000)["seconds"]["high"], 600);
    assert_eq!(answer(&[at_line], 5_000, 5_000)["big"], true);
    assert_eq!(answer(&[under_line], 5_000, 5_000)["seconds"]["high"], 598);
    assert_eq!(answer(&[under_line], 5_000, 5_000)["big"], false);
}

#[test]
fn issues_closed_from_other_repositories_count_towards_the_high_end() {
    // A tracker-only repository: 500 issues, all closed by pull requests in other repositories, so
    // none of its own pull requests is merged. Each closed issue still brings a closing pull request
    // whose details and CI the load reads.
    let tracker = RepositorySize {
        issues: 500,
        merged: 0,
        closed: 500,
    };
    let ci = |end| load_stages(&[tracker], 1, end)[3].sent;
    assert_eq!(ci(End::Low), 0);
    assert!(ci(End::High) >= (500 * CI_REQUESTS_PER_PULL_HUNDREDTHS.high).div_ceil(100));
    assert_eq!(answer(&[tracker], 5_000, 5_000)["big"], true);
}

#[test]
fn a_combined_estimate_keeps_the_hundred_request_ceiling() {
    // One installation page of two repositories with 150 issues and 40 merged pull requests
    // each: the cap's free rate read, the inventory and 4 issue pages, then 10 installation pages,
    // 2 merged pages and 4 detail batches leave 78 of the 467 CI requests 80 pull requests could
    // cost.
    let member = RepositorySize {
        issues: 150,
        merged: 40,
        closed: 40,
    };
    let high = load_stages(&[member, member], 1, End::High);
    assert_eq!(high[3].sent, 78);
    assert_eq!(answer(&[member, member], 5_000, 5_000)["fits"], true);
    // Two of 5,000 issues need the rate read, the inventory and 100 issue pages before any shows.
    let huge = RepositorySize {
        issues: 5_000,
        merged: 40,
        closed: 40,
    };
    let estimate = answer(&[huge, huge], 5_000, 5_000);
    assert_eq!(estimate["stageOneRequests"], 102);
    assert_eq!(estimate["fits"], false);
    assert_eq!(estimate["big"], true);
}

#[test]
fn a_large_inventory_keeps_every_range_ordered() {
    // An installation of 40,000 repositories is 400 inventory pages, more than the engineering
    // flow read's own cap, whatever the one selected repository holds.
    let sizes = [RepositorySize {
        issues: 1,
        merged: 0,
        closed: 0,
    }];
    for end in [End::Low, End::High] {
        let engineering = &load_stages(&sizes, 400, end)[2];
        assert!(engineering.sent <= u64::from(ENGINEERING_REQUEST_CAP));
    }
    let estimate =
        serde_json::to_value(estimate(&sizes, 400, 3, &budget(5_000), &budget(5_000))).unwrap();
    for (label, range) in [
        ("seconds", &estimate["seconds"]),
        ("core", &estimate["core"]),
        ("graphql", &estimate["graphql"]),
    ] {
        assert!(
            range["low"].as_u64() <= range["high"].as_u64(),
            "{label}: {range}"
        );
    }
}

fn inventory(repositories: &[(&str, bool)]) -> String {
    json_response(
        200,
        &json!({"total_count": repositories.len(), "repositories": repositories.iter().map(|(id, has_issues)| json!({
            "node_id": id, "full_name": format!("octo-team/{}", id.to_lowercase()),
            "private": false, "archived": false, "has_issues": has_issues,
        })).collect::<Vec<_>>()}),
    )
}

fn sizes_answer(nodes: Value) -> String {
    json_response(200, &json!({"data": {"nodes": nodes}}))
}

fn size_node(id: &str, issues: Value, merged: Value, closed: Value) -> Value {
    json!({
        "id": id, "issues": {"totalCount": issues}, "pullRequests": {"totalCount": merged},
        "closedIssues": {"totalCount": closed},
    })
}

fn refs(ids: &[&str]) -> Vec<GithubRepositoryRef> {
    ids.iter()
        .map(|id| GithubRepositoryRef {
            installation_id: 101,
            repository_id: (*id).into(),
        })
        .collect()
}

async fn probe(
    answers: Vec<String>,
    ids: &[&str],
) -> (
    Result<GithubRepositoryEstimate, GithubRepositoriesFailure>,
    Vec<String>,
) {
    let server = serve_in_order(answers, None);
    let result =
        estimate_fetch_impl(&client(), &server.base, &connected_session(), &refs(ids)).await;
    (result, request_lines(&server))
}

#[tokio::test]
async fn the_probe_sends_only_its_inventory_size_and_rate_reads() {
    let server = serve_in_order(
        vec![
            inventory(&[("R_SMALL", true)]),
            sizes_answer(json!([size_node(
                "R_SMALL",
                json!(40),
                json!(20),
                json!(10)
            )])),
            aggregate_rate_answer(500, 400),
        ],
        None,
    );
    let estimate = estimate_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &refs(&["R_SMALL"]),
    )
    .await
    .unwrap();
    assert_eq!(
        request_lines(&server),
        vec![
            "GET /user/installations/101/repositories?per_page=100&page=1 HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "GET /rate_limit HTTP/1.1",
        ]
    );
    let query: Value = serde_json::from_str(&request_body(&server.raw_requests()[1])).unwrap();
    assert_eq!(query["variables"], json!({"ids": ["R_SMALL"]}));
    assert_eq!(
        serde_json::to_value(estimate).unwrap(),
        json!({
            "issues": 40, "mergedPullRequests": 20, "repositories": 1, "probeRequests": 3,
            "stageOneRequests": 2, "fits": true, "big": false,
            "firstSeconds": {"low": 2, "high": 7},
            "seconds": {"low": 9, "high": 179},
            "core": {"low": 4, "high": 205, "remaining": 500, "reset": RESET_S},
            "graphql": {"low": 3, "high": 26, "remaining": 400, "reset": RESET_S},
        })
    );
}

#[tokio::test]
async fn a_probe_never_turns_a_missing_size_into_a_figure() {
    let good = || size_node("R_A", json!(40), json!(20), json!(10));
    let pair = || inventory(&[("R_A", true), ("R_B", true)]);
    let cases: Vec<(&str, Vec<String>, Option<usize>, GithubFailure)> = vec![
        (
            "a null node",
            vec![pair(), sizes_answer(json!([good(), null]))],
            Some(1),
            GithubFailure::RepositoryUnreadable,
        ),
        (
            "a missing count",
            vec![
                pair(),
                sizes_answer(
                    json!([good(), {"id": "R_B", "issues": {}, "pullRequests": {"totalCount": 3}}]),
                ),
            ],
            Some(1),
            GithubFailure::BadPage,
        ),
        (
            "a count as a string",
            vec![
                pair(),
                sizes_answer(json!([
                    good(),
                    size_node("R_B", json!(4), json!("3"), json!(2))
                ])),
            ],
            Some(1),
            GithubFailure::BadPage,
        ),
        (
            "another repository's id",
            vec![
                pair(),
                sizes_answer(json!([
                    good(),
                    size_node("R_OTHER", json!(4), json!(3), json!(2))
                ])),
            ],
            Some(1),
            GithubFailure::BadPage,
        ),
        (
            "an answer of access refusals",
            vec![
                pair(),
                json_response(
                    200,
                    &json!({"data": {"nodes": [null, null]}, "errors": [
                        {"type": "FORBIDDEN", "message": "Resource not accessible"},
                        {"type": "FORBIDDEN", "message": "Resource not accessible"},
                    ]}),
                ),
            ],
            None,
            GithubFailure::RepositoryUnreadable,
        ),
        (
            "a malformed rate status",
            vec![
                pair(),
                sizes_answer(json!([
                    good(),
                    size_node("R_B", json!(4), json!(3), json!(2))
                ])),
                json_response(200, &json!({"resources": {"core": {"remaining": "many"}}})),
            ],
            None,
            GithubFailure::RepositoryBudgetUnreadable,
        ),
        (
            "a refusal to answer so soon",
            vec![pair(), json_response(429, &json!({"message": "slow down"}))],
            None,
            GithubFailure::RateLimited {
                reset: None,
                retry: None,
            },
        ),
        (
            "issues turned off",
            vec![inventory(&[("R_A", true), ("R_B", false)])],
            Some(1),
            GithubFailure::RepositoryIssuesDisabled,
        ),
    ];
    for (label, answers, index, kind) in cases {
        let sent = answers.len();
        let (result, requests) = probe(answers, &["R_A", "R_B"]).await;
        let failure = result.expect_err(label);
        assert_eq!(failure.repository_index, index, "{label}");
        assert_eq!(failure.failure, kind, "{label}");
        assert_eq!(requests.len(), sent, "{label}");
    }
}

#[tokio::test]
async fn a_probe_refuses_a_closed_issue_count_it_cannot_read() {
    let pair = || inventory(&[("R_A", true), ("R_B", true)]);
    let good = || size_node("R_A", json!(40), json!(20), json!(10));
    let unreadable = [
        ("missing", None),
        ("null", Some(json!(null))),
        ("negative", Some(json!(-1))),
        ("fractional", Some(json!(1.5))),
        ("a string", Some(json!("3"))),
        ("past the safe integer", Some(json!(JS_SAFE_INTEGER + 1))),
    ];
    for (label, closed) in unreadable {
        let mut node = size_node("R_B", json!(4), json!(3), json!(2));
        match closed {
            Some(count) => node["closedIssues"]["totalCount"] = count,
            None => node["closedIssues"] = json!({}),
        }
        let answers = vec![pair(), sizes_answer(json!([good(), node]))];
        let (result, requests) = probe(answers, &["R_A", "R_B"]).await;
        let failure = result.expect_err(label);
        assert_eq!(failure.repository_index, Some(1), "{label}");
        assert_eq!(failure.failure, GithubFailure::BadPage, "{label}");
        assert_eq!(requests.len(), 2, "{label}");
    }
}

#[tokio::test]
async fn an_estimate_leaves_a_running_read_current() {
    let state = connected_session();
    let load_client = client();
    let load = begin_pull(&load_client, "http://127.0.0.1:9", &state, &|_| {})
        .await
        .unwrap();
    let server = serve_in_order(
        vec![
            inventory(&[("R_SMALL", true)]),
            sizes_answer(json!([size_node(
                "R_SMALL",
                json!(40),
                json!(20),
                json!(10)
            )])),
            aggregate_rate_answer(500, 400),
        ],
        None,
    );
    estimate_fetch_impl(&client(), &server.base, &state, &refs(&["R_SMALL"]))
        .await
        .unwrap();
    assert_eq!(load.guard(), Ok(()));
}

// The size check takes the credential before its first request, so a session holding none, or
// one whose token has lapsed, is refused with no request.
#[tokio::test]
async fn an_estimate_read_without_a_live_credential_asks_nothing() {
    let server = serve_in_order(
        vec![
            inventory(&[("R_SMALL", true)]),
            sizes_answer(json!([size_node(
                "R_SMALL",
                json!(40),
                json!(20),
                json!(10)
            )])),
            aggregate_rate_answer(500, 400),
        ],
        None,
    );
    let lapsed = connected_session();
    lock_field(&lapsed.cell)
        .current
        .as_mut()
        .unwrap()
        .expires_at = SystemTime::now();
    for (state, expected) in [
        (GithubSession::default(), GithubFailure::NotConnected),
        (lapsed, GithubFailure::AuthExpired),
    ] {
        let refusal = estimate_fetch_impl(&client(), &server.base, &state, &refs(&["R_SMALL"]))
            .await
            .err();
        assert_eq!(refusal.map(|failure| failure.failure), Some(expected));
    }
    assert!(
        server.raw_requests().is_empty(),
        "an estimate with no live credential asks GitHub nothing"
    );
}
