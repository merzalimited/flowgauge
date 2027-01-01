use super::*;
use crate::github::checks::{LimitClock, LimitWait, CI_LANES};
use crate::github::commands::repository_ci_detail;
use crate::github::project::cancel_project_pull;
use crate::github::sign_in::{commit_if_current, disconnect_impl, Session};
use crate::github::test_support::{
    aggregate_answers, aggregate_member_answers, aggregate_rate_answer, aggregate_refs,
    budget_exhausted, cache_row, ci_cache_body, ci_cache_in, ci_kind, client, commits,
    connected_session, counted, every_grant, finish_repository_merged, github_read_lines,
    installations_body, installations_line, json_response_with_header, member_reviews, more,
    no_check_runs, no_statuses, ok, other_entry, pending_ids, queued_http_server, rate_limited,
    read_count, read_field, read_keys, read_members, read_row, replace_quality_limits,
    repository_fixture, repository_inventory_answers, repository_issue_answers,
    repository_read_and_merged, request_body, request_line, request_lines, rest_ci_reads, runs,
    seed_cache_rows, selected_repository_answers, serve_in_order, with_aggregate_budget,
    with_entry, write_row, HeldServer, LOGIN, OID_110, READ_LINE_KEYS, RESET, RESET_S, TOKEN,
};
use crate::github::test_support::{
    no_limit_wait, pr502_runs_answer, record_wait, repository_ci_routes,
    repository_ci_routes_answering_runs_502, HeldWait, PR502_RUNS,
};
use crate::github::{github_instant, start_project_pull, CLOSING_PRS_READ};
use crate::test_support::{
    json_response, scripted_http_server_in_turn, ScriptedServer, TempDir, ThreadLogCapture,
};
use serde_json::json;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

#[tokio::test]
async fn repositories_read_is_atomic_and_preserves_qualified_membership() {
    for empty in [false, true] {
        let server = queued_http_server(aggregate_answers(empty));
        let state = connected_session();
        let dto = repositories_read_and_ci(
            &client(),
            &server.base,
            &state,
            &aggregate_refs(),
            &|_| {},
            &no_limit_wait,
        )
        .await
        .unwrap();
        assert_eq!(dto["reads"].as_array().unwrap().len(), 2);
        assert_eq!(dto["reads"][0]["repository"]["id"], "R_A");
        assert_eq!(dto["reads"][1]["repository"]["id"], "R_B");
        assert_eq!(dto["reads"][0]["readAt"], dto["reads"][1]["readAt"]);
        assert_eq!(dto["reads"][0]["issues"][0]["number"], 1);
        if empty {
            assert_eq!(dto["reads"][1]["issues"], json!([]));
        } else {
            assert_eq!(dto["reads"][1]["issues"][0]["number"], 1);
            assert_ne!(
                dto["reads"][0]["issues"][0]["id"],
                dto["reads"][1]["issues"][0]["id"]
            );
            assert_eq!(dto["reads"][1]["issues"][0]["repository"], "octo-team/b");
        }
        let encoded = dto.to_string();
        assert!(!encoded.contains(TOKEN) && !encoded.contains("SENTINEL-BODY"));
        let raw = server.raw_requests();
        assert_eq!(raw.len(), 10);
        assert!(raw[1].starts_with("GET /user/installations/101/repositories?per_page=100&page=1 "));
        assert!(raw[2].starts_with("GET /user/installations/101/repositories?per_page=100&page=2 "));
        assert!(raw[3].starts_with("GET /user/installations/202/repositories?per_page=100&page=1 "));
        assert!(raw.iter().all(|r| !r.contains("evil.invalid")));
        // Stage one and the merged read each take the floor once.
        assert_eq!(state.pull_generation.load(Ordering::SeqCst), 2);
    }
    let mut invalid = vec![vec![], vec![aggregate_refs().remove(0)]];
    for (installation, id) in [
        (0, "R_A"),
        (JS_SAFE_INTEGER + 1, "R_A"),
        (101, "bad id"),
        (101, "R_B"),
    ] {
        let mut refs = aggregate_refs();
        refs[0] = GithubRepositoryRef {
            installation_id: installation,
            repository_id: id.into(),
        };
        invalid.push(refs);
    }
    invalid.push(
        (0..101)
            .map(|n| GithubRepositoryRef {
                installation_id: 101,
                repository_id: format!("R_{n}"),
            })
            .collect(),
    );
    for refs in invalid {
        let server = queued_http_server(vec![]);
        let refused = repositories_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            &refs,
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(refused.repository_index, None);
        assert_eq!(refused.failure, GithubFailure::BadRepositoryRef);
        assert!(server.raw_requests().is_empty());
    }
    assert!(serde_json::from_value::<GithubRepositoryRef>(
        json!({"installationId":101,"repositoryId":"R_A","url":"https://evil.invalid"})
    )
    .is_err());
    for cause in ["ungranted", "incomplete", "auth"] {
        let mut answers = aggregate_answers(false);
        let count = match cause {
            "ungranted" => {
                let foreign = with_aggregate_budget(aggregate_member_answers(
                    "R_FOREIGN",
                    "octo-team/foreign",
                    false,
                ));
                answers[3] = foreign[0].clone();
                answers[4] = foreign[1].clone();
                5
            }
            "incomplete" => {
                answers[6] = answers[6].replace("\"totalCount\":1", "\"totalCount\":2");
                7
            }
            "auth" => {
                answers[6] = json_response(401, &json!({"message":"SENTINEL-BODY"}));
                7
            }
            _ => unreachable!(),
        };
        answers.truncate(count);
        let server = queued_http_server(answers);
        let state = connected_session();
        let failure =
            repositories_fetch_impl(&client(), &server.base, &state, &aggregate_refs(), &|_| {})
                .await
                .unwrap_err();
        assert_eq!(failure.repository_index, Some(1), "{cause}");
        assert_eq!(
            failure.failure,
            match cause {
                "ungranted" => GithubFailure::RepositoryUnreadable,
                "auth" => GithubFailure::AuthRevoked,
                _ => GithubFailure::InconsistentInventory,
            }
        );
        assert!(!serde_json::to_string(&failure)
            .unwrap()
            .contains("SENTINEL-BODY"));
        if cause == "auth" {
            assert!(lock_field(&state.cell).current.is_none());
        }
        assert_eq!(server.raw_requests().len(), count);
        assert!(!server
            .raw_requests()
            .iter()
            .any(|request| request.contains("pullRequests(first")));
    }
    let mut refs = aggregate_refs();
    refs[1].installation_id = 101;
    let shared_inventory = ok(&json!({"total_count":2,"repositories":[
        {"node_id":"R_A","full_name":"octo-team/a","private":false,"archived":false,"has_issues":true},
        {"node_id":"R_B","full_name":"octo-team/b","private":false,"archived":false,"has_issues":true}
    ]}));
    for conflict in [false, true] {
        let base = aggregate_answers(false);
        let body = |response: &str| {
            serde_json::from_str::<Value>(response.split("\r\n\r\n").nth(1).unwrap()).unwrap()
        };
        let closing = json!({"totalCount":1,"nodes":[{"id":"PR_SHARED","number":501,
            "repository":{"nameWithOwner":"octo-team/a"},"mergedAt":"2026-08-20T12:00:00Z","body":""}]});
        let mut a = body(&base[5]);
        let mut b = body(&base[6]);
        a["data"]["node"]["issues"]["nodes"][0]["closedByPullRequestsReferences"] = closing.clone();
        b["data"]["node"]["issues"]["nodes"][0]["closedByPullRequestsReferences"] = closing;
        if conflict {
            b["data"]["node"]["issues"]["nodes"][0]["closedByPullRequestsReferences"]["nodes"][0]
                ["number"] = json!(502);
        }
        let mut pull = repository_fixture()["graphql"]["linkedPulls"]["data"]["nodes"][0].clone();
        pull["id"] = json!("PR_SHARED");
        pull["headRefOid"] = json!(OID_110);
        pull["crossRefs"] = json!({"nodes":[],"pageInfo":{"hasNextPage":false}});
        let mut members = vec![shared_inventory.clone(), ok(&a), ok(&b)];
        if !conflict {
            members.extend([
                ok(&installations_body(&[(
                    "octo-team",
                    json!({"checks":"read","statuses":"read"}),
                )])),
                ok(&body(&base[8])),
                ok(&body(&base[9])),
                ok(&json!({"data":{"nodes":[pull]}})),
                ok(&commits(&[OID_110.into()])),
                no_check_runs(),
                no_statuses(),
            ]);
        }
        let mut responses = vec![aggregate_rate_answer(500, 500)];
        responses.extend(with_aggregate_budget(members));
        let server = queued_http_server(responses);
        let result = repositories_read_and_ci(
            &client(),
            &server.base,
            &connected_session(),
            &refs,
            &|_| {},
            &no_limit_wait,
        )
        .await;
        if conflict {
            let failure = result.unwrap_err();
            assert_eq!(failure.repository_index, None);
            assert_eq!(failure.failure, GithubFailure::BadPage);
            assert_eq!(server.raw_requests().len(), 4);
        } else {
            let dto = serde_json::to_value(result.unwrap()).unwrap();
            assert_eq!(server.raw_requests().len(), 11);
            let a = &dto["reads"][0]["issues"][0]["closingPrs"]["reviews"][0];
            let b = &dto["reads"][1]["issues"][0]["closingPrs"]["reviews"][0];
            assert_eq!(a, b);
            assert_eq!(a["reverts"], json!([]));
            assert_eq!(a["ci"], ci_kind("nochecks"));
            assert!(dto.get("qualityLimits").is_none());
            assert_eq!(
                server
                    .raw_requests()
                    .iter()
                    .filter(
                        |request| request.starts_with("GET /user/installations/101/repositories")
                    )
                    .count(),
                1
            );
            assert_eq!(
                server
                    .raw_requests()
                    .iter()
                    .filter(|request| request.contains("nodes(ids:$ids)"))
                    .count(),
                1
            );
        }
    }
}

#[tokio::test]
async fn repositories_read_uses_one_request_and_rate_budget() {
    // Handwritten ledger: 6 core + 1 permissions + 2 inventories + 4 batches = 13;
    // 29 complete three-call CI verdicts reach exactly 100.
    let fixture = repository_fixture();
    let mut responses = vec![aggregate_rate_answer(500, 500)];
    let mut members = vec![json_response(
        200,
        &json!({"total_count":2,"repositories":
        (["A", "B"].map(|suffix| json!({"node_id":format!("R_{suffix}"),
            "full_name":format!("octo-team/{}",suffix.to_lowercase()),
            "private":false,"archived":false,"has_issues":true})))}),
    )];
    for suffix in ["A", "B"] {
        let id = format!("R_{suffix}");
        let name = format!("octo-team/{}", suffix.to_lowercase());
        for page in 0..2 {
            let nodes: Vec<Value> = (page*100..((page+1)*100).min(150)).map(|index| {
                let mut issue = fixture["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"][0].clone();
                issue["id"] = json!(format!("I_{suffix}_{index}"));
                issue["number"] = json!(index+1);
                issue["repository"] = json!({"id":id,"nameWithOwner":name});
                issue["labels"] = json!({"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}});
                // A minute apart, every A newer than every B and a lower index newer than a
                // higher one, so newest first is the order the ledger above counts.
                let minutes = 39 - index + if suffix == "A" { 40 } else { 0 };
                issue["closedByPullRequestsReferences"] = if index < 40 {
                    json!({"totalCount":1,"nodes":[{"id":format!("PR_{suffix}_{index}"),
                        "number":index+501,"repository":{"nameWithOwner":name},
                        "mergedAt":format!("2026-08-20T{:02}:{:02}:00Z", 10 + minutes / 60, minutes % 60),
                        "body":""}]})
                } else {json!({"totalCount":0,"nodes":[]})};
                issue
            }).collect();
            members.push(json_response(
                200,
                &json!({"data":{"node":{"id":id,"nameWithOwner":name,
                "issues":{"totalCount":150,"nodes":nodes,"pageInfo":{"hasNextPage":page==0,
                "endCursor":if page==0 {json!("next")} else {Value::Null}}}}}}),
            ));
        }
    }
    members.push(json_response(
        200,
        &installations_body(&[("octo-team", json!({"checks":"read","statuses":"read"}))]),
    ));
    for suffix in ["A", "B"] {
        let name = format!("octo-team/{}", suffix.to_lowercase());
        let nodes: Vec<_>=(0..40).map(|index|json!({"id":format!("PR_{suffix}_{index}"),
            "number":index+501,"mergedAt":"2026-08-20T12:00:00Z",
            "repository":{"id":format!("R_{suffix}"),"nameWithOwner":name},
            "closingIssuesReferences":{"totalCount":1,"nodes":[{"id":format!("I_{suffix}_{index}")}],
                "pageInfo":{"hasNextPage":false,"endCursor":null}}})).collect();
        members.push(json_response(
            200,
            &json!({"data":{"node":{"id":format!("R_{suffix}"),
            "nameWithOwner":name,"pullRequests":{"totalCount":40,"nodes":nodes,
            "pageInfo":{"hasNextPage":false,"endCursor":null}}}}}),
        ));
    }
    // Details are asked in merged order, A0..A39 then B0..B39, and answered 25 to a request.
    let merged_ids: Vec<String> = ["A", "B"]
        .iter()
        .flat_map(|suffix| (0..40).map(move |index| format!("PR_{suffix}_{index}")))
        .collect();
    for chunk in merged_ids.chunks(25) {
        let nodes: Vec<Value> = chunk
            .iter()
            .map(|id| {
                let mut pull = fixture["graphql"]["linkedPulls"]["data"]["nodes"][0].clone();
                pull["id"] = json!(id);
                pull["headRefOid"] = json!(OID_110);
                pull["crossRefs"] = json!({"nodes":[],"pageInfo":{"hasNextPage":false}});
                pull["draftEvents"] = json!({"nodes":[],"pageInfo":{"hasNextPage":false}});
                pull["forcePushes"] = json!({"totalCount":0});
                pull
            })
            .collect();
        members.push(json_response(200, &json!({"data":{"nodes":nodes}})));
    }
    for _ in 0..80 {
        members.push(ok(&commits(&[OID_110.into()])));
        members.push(no_check_runs());
        members.push(no_statuses());
    }
    responses.extend(with_aggregate_budget(members));
    let complete_responses = responses.clone();
    responses.truncate(100);
    let server = queued_http_server(responses);
    let refs: Vec<_> = ["R_A", "R_B"]
        .map(|id| GithubRepositoryRef {
            installation_id: 101,
            repository_id: id.into(),
        })
        .into();
    let read = repositories_read_and_ci(
        &client(),
        &server.base,
        &connected_session(),
        &refs,
        &|_| {},
        &no_limit_wait,
    )
    .await
    .expect("complete issue inventories survive bounded optional evidence");
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(server.raw_requests().len(), 100);
    assert_eq!(dto["reads"][0]["issues"].as_array().unwrap().len(), 150);
    assert_eq!(dto["reads"][1]["issues"].as_array().unwrap().len(), 150);
    for (index, id) in ["R_A", "R_B"].iter().enumerate() {
        assert_eq!(dto["reads"][index]["repository"]["id"], *id);
        assert_eq!(
            dto["reads"][index]["mergedPullRequests"],
            json!({"kind":"read","readCount":40,"totalCount":40,"unlinkedCount":0,"capped":false})
        );
    }
    let raw = server.raw_requests();
    assert_eq!(
        raw.iter()
            .take(6)
            .filter(|request| request.contains("issues(first:100"))
            .count(),
        4
    );
    assert!(raw[6].starts_with("GET /user/installations?per_page=100&page=1 "));
    assert_eq!(
        raw.iter()
            .filter(|request| request.contains("nodes(ids:$ids)"))
            .count(),
        4
    );
    let verdicts: Vec<_> = dto["reads"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|member| member["issues"].as_array().unwrap())
        .flat_map(|issue| issue["closingPrs"]["reviews"].as_array().unwrap())
        .map(|review| review["ci"]["kind"].as_str().unwrap_or("unavailable"))
        .collect();
    assert_eq!(
        verdicts.iter().filter(|kind| **kind == "nochecks").count(),
        29
    );
    assert_eq!(
        verdicts.iter().filter(|kind| **kind == "capped").count(),
        51
    );
    assert_eq!(
        dto["qualityLimits"],
        json!([
            {"repositoryId":"R_A","reason":"request-cap","stages":["ci"],"reset":null,"retryAfterSeconds":null},
            {"repositoryId":"R_B","reason":"request-cap","stages":["ci"],"reset":null,"retryAfterSeconds":null}
        ])
    );
    assert!(dto["reads"]
        .as_array()
        .unwrap()
        .iter()
        .all(|member| member["ciBudgetReset"].is_null()));
    // A hard stop cannot discard earlier verdicts or send in another resource family.
    for (label, at, response, reason, reset, retry) in [
        (
            "CI hard rate",
            16,
            json_response_with_header(
                429,
                &format!("x-ratelimit-reset: {RESET_S}\r\nRetry-After: 60"),
                &json!({}),
            ),
            "rate-limit",
            json!(RESET),
            json!(60),
        ),
        (
            "CI rate without reset",
            16,
            json_response(429, &json!({})),
            "rate-limit",
            Value::Null,
            Value::Null,
        ),
        (
            "CI reserve",
            15,
            complete_responses[15]
                .replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49"),
            "reserve",
            json!(RESET),
            Value::Null,
        ),
        (
            "CI refused reserve",
            16,
            json_response_with_header(
                503,
                &format!("x-ratelimit-resource: core\r\nx-ratelimit-remaining: 49\r\nx-ratelimit-reset: {RESET_S}"),
                &json!({"message":"Service unavailable"}),
            ),
            "reserve",
            json!(RESET),
            Value::Null,
        ),
        (
            "CI secondary without retry",
            16,
            json_response_with_header(
                403,
                "x-ratelimit-resource: core\r\nx-ratelimit-remaining: 500",
                &json!({"message":"You have exceeded a SECONDARY RATE LIMIT."}),
            ),
            "rate-limit",
            Value::Null,
            Value::Null,
        ),
        (
            "details refused reserve",
            10,
            json_response_with_header(
                200,
                &format!("x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 49\r\nx-ratelimit-reset: {RESET_S}"),
                &json!({"errors":[{"type":"FORBIDDEN","message":"Resource not accessible"}]}),
            ),
            "reserve",
            json!(RESET),
            Value::Null,
        ),
        (
            "details secondary without retry",
            10,
            json_response_with_header(
                200,
                &format!("x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 500\r\nx-ratelimit-reset: {RESET_S}"),
                &json!({"errors":[{"message":"You have exceeded a secondary rate limit."}]}),
            ),
            "rate-limit",
            json!(RESET),
            Value::Null,
        ),
        (
            "CI success metadata",
            16,
            ok(&commits(&[OID_110.into()])),
            "budget-unreadable",
            Value::Null,
            Value::Null,
        ),
        (
            "details GraphQL rate",
            10,
            json_response_with_header(
                200,
                &format!("x-ratelimit-reset: {RESET_S}"),
                &json!({"errors":[{"type":"RATE_LIMITED"}]}),
            ),
            "rate-limit",
            json!(RESET),
            Value::Null,
        ),
    ] {
        // A CI request GitHub rate-limits is waited out and sent again up to three times, so the
        // row serves its answer for the first try and every retry, and the fourth settles it.
        let waits: &[u64] = match label {
            "CI hard rate" => &[60, 60, 60],
            "CI rate without reset" | "CI secondary without retry" => &[60, 120, 240],
            _ => &[],
        };
        let mut responses = complete_responses.clone();
        responses.splice(at..=at, std::iter::repeat_n(response, 4));
        // Later replies stay queued so a transport after the stop is counted.
        responses.truncate(100);
        let server = queued_http_server(responses);
        let recorded = Mutex::new(Vec::new());
        let dto = serde_json::to_value(
            repositories_read_and_ci(
                &client(),
                &server.base,
                &connected_session(),
                &refs,
                &|_| {},
                &|wait| record_wait(&recorded, wait),
            )
            .await
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            server.raw_requests().len(),
            if waits.is_empty() { at + 1 } else { at + 4 },
            "{label}"
        );
        assert_eq!(
            lock_field(&recorded).clone(),
            waits
                .iter()
                .map(|seconds| Duration::from_secs(*seconds))
                .collect::<Vec<_>>(),
            "{label}"
        );
        assert_eq!(dto["reads"][0]["issues"].as_array().unwrap().len(), 150);
        assert_eq!(dto["reads"][1]["issues"].as_array().unwrap().len(), 150);
        let a = dto["reads"][0]["issues"].as_array().unwrap();
        let completed = if label.starts_with("details") { 0 } else { 1 };
        assert_eq!(
            a.iter()
                .filter(|issue| issue["closingPrs"]["reviews"][0]["ci"]["kind"] == "nochecks")
                .count(),
            completed,
            "{label}"
        );
        for (index, id) in ["R_A", "R_B"].iter().enumerate() {
            assert_eq!(dto["qualityLimits"][index]["repositoryId"], *id);
            assert_eq!(dto["qualityLimits"][index]["reason"], reason);
            assert_eq!(dto["qualityLimits"][index]["reset"], reset);
            assert_eq!(dto["qualityLimits"][index]["retryAfterSeconds"], retry);
            assert_eq!(
                dto["qualityLimits"][index]["stages"],
                if label.starts_with("details") {
                    json!(["pull-details", "ci"])
                } else {
                    json!(["ci"])
                }
            );
        }
        if label.starts_with("details") {
            assert_eq!(a[0]["closingPrs"]["reviews"][0]["reverts"], json!([]));
            assert!(a[25]["closingPrs"]["reviews"][0]["reverts"].is_null());
        } else {
            let expected = if reset.is_null() || label == "CI refused reserve" {
                "unreadable"
            } else {
                "budgetexhausted"
            };
            assert_eq!(a[1]["closingPrs"]["reviews"][0]["ci"]["kind"], expected);
            assert_eq!(dto["reads"][0]["ciBudgetReset"], reset);
        }
    }
    for complete_page in [false, true] {
        let mut responses = complete_responses.clone();
        let mut inventory = fixture["graphql"]["merged1"].clone();
        inventory["data"]["node"]["id"] = json!("R_A");
        inventory["data"]["node"]["nameWithOwner"] = json!("octo-team/a");
        let mut pull = inventory["data"]["node"]["pullRequests"]["nodes"][0].clone();
        pull["repository"] = json!({"id":"R_A","nameWithOwner":"octo-team/a"});
        pull["closingIssuesReferences"] = json!({"totalCount":1,"nodes":[{"id":"I_A_0"}],"pageInfo":{"hasNextPage":false,"endCursor":null}});
        inventory["data"]["node"]["pullRequests"] = json!({"totalCount":if complete_page {1} else {2},"nodes":[pull],
            "pageInfo":{"hasNextPage":!complete_page,"endCursor":if complete_page {Value::Null} else {json!("merged-next")}}});
        responses[7] = with_aggregate_budget(vec![ok(&inventory)]).remove(0);
        if complete_page {
            responses[7] =
                responses[7].replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
            responses.truncate(8);
        } else {
            responses[8] = rate_limited(RESET_S);
            responses.truncate(9);
        }
        let server = queued_http_server(responses);
        let dto = repositories_read_and_merged(
            &client(),
            &server.base,
            &connected_session(),
            &refs,
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(
            dto["reads"][0]["mergedPullRequests"],
            json!({"kind":"read","readCount":1,"totalCount":if complete_page {1} else {2},"unlinkedCount":0,"capped":!complete_page})
        );
        assert_eq!(
            dto["reads"][1]["mergedPullRequests"],
            json!({"kind":"unavailable","reason":"budget"})
        );
        assert_eq!(
            dto["qualityLimits"][0]["stages"],
            if complete_page {
                json!(["pull-details", "ci"])
            } else {
                json!(["merged-pulls", "pull-details", "ci"])
            }
        );
        assert_eq!(
            dto["qualityLimits"][1]["stages"],
            json!(["merged-pulls", "pull-details", "ci"])
        );
        assert_eq!(
            server.raw_requests().len(),
            if complete_page { 8 } else { 9 }
        );
    }
    // Headerless server errors and malformed optional replies keep their ordinary unavailable
    // classification, and do not stop unrelated evidence as if the budget were exhausted.
    for (at, response) in [
        (13, json_response(503, &json!({}))),
        (13, json_response(403, &json!({"message":"Resource not accessible"}))),
        (13, json_response(403, &json!({"message":403}))),
        (13, json_response(403, &json!({"message":{"message":"secondary rate limit"}}))),
        (13, json_response(403, &json!({"error":{"message":"secondary rate limit"}}))),
        (
            13,
            json_response_with_header(
                503,
                &format!("x-ratelimit-resource: core\r\nx-ratelimit-remaining: 49\r\nx-ratelimit-remaining: 500\r\nx-ratelimit-reset: {RESET_S}"),
                &json!({}),
            ),
        ),
        (
            9,
            json_response_with_header(
                200,
                &format!("x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 49\r\nx-ratelimit-remaining: 500\r\nx-ratelimit-reset: {RESET_S}"),
                &json!({"errors":[{"type":"FORBIDDEN","message":"Resource not accessible"}]}),
            ),
        ),
        (9, json_response(200, &json!({"errors":[{"type":"FORBIDDEN","message":"Resource not accessible"}]}))),
        (9, json_response(200, &json!({"errors":[{"message":"An ordinary query error"}]}))),
        (9, json_response(200, &json!({"errors":[{"message":403}]}))),
        (9, json_response(200, &json!({"errors":[{"message":{"message":"secondary rate limit"}}]}))),
        (9, json_response(200, &json!({"message":"secondary rate limit","errors":[{"type":"FORBIDDEN"}]}))),
        (
            9,
            with_aggregate_budget(vec![ok(&json!({"data":{"nodes":[]}}))]).remove(0),
        ),
    ] {
        let mut responses = complete_responses.clone();
        responses[at] = response;
        if at == 13 {
            responses.drain(14..16);
        }
        responses.truncate(100);
        let server = queued_http_server(responses);
        let dto = serde_json::to_value(
            repositories_read_and_ci(
                &client(),
                &server.base,
                &connected_session(),
                &refs,
                &|_| {}, &no_limit_wait)
            .await
            .unwrap(),
        )
        .unwrap();
        let pr = &dto["reads"][0]["issues"][0]["closingPrs"]["reviews"][0];
        if at == 13 {
            assert_eq!(pr["ci"], ci_kind("unreadable"));
        } else {
            assert!(pr["reverts"].is_null());
            assert!(pr["ci"].is_null());
        }
        assert_eq!(dto["qualityLimits"][0]["reason"], "request-cap");
        for limit in dto["qualityLimits"].as_array().unwrap() {
            assert!(!limit["stages"]
                .as_array()
                .unwrap()
                .contains(&json!("pull-details")));
        }
        assert_eq!(server.raw_requests().len(), 100);
    }
    let mut responses = complete_responses.clone();
    responses[16] = json_response(401, &json!({}));
    responses.truncate(17);
    let server = queued_http_server(responses);
    let state = connected_session();
    let failure = repositories_read_and_ci(
        &client(),
        &server.base,
        &state,
        &refs,
        &|_| {},
        &no_limit_wait,
    )
    .await
    .unwrap_err();
    assert_eq!(failure.repository_index, None);
    assert_eq!(failure.failure, GithubFailure::AuthRevoked);
    assert!(lock_field(&state.cell).current.is_none());
    assert_eq!(server.raw_requests().len(), 17);
    let server = queued_http_server(aggregate_answers(false));
    let read = repositories_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        &aggregate_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(read["reads"].as_array().unwrap().len(), 2);
    assert!(read.get("qualityLimits").is_none());
    assert_eq!(server.raw_requests().len(), 10);
    for (label, at, reply, expected_index, expected_reason) in [
        (
            "core headerless server",
            6,
            json_response(503, &json!({})),
            Some(1),
            GithubFailure::HttpStatus { status: 503 },
        ),
        (
            "core missing metadata",
            6,
            json_response(200, &json!({"data":{}})),
            Some(1),
            GithubFailure::RepositoryBudgetUnreadable,
        ),
        (
            "core hard rate",
            6,
            json_response_with_header(429, "Retry-After: 60", &json!({})),
            Some(1),
            GithubFailure::RateLimited {
                reset: None,
                retry: Some(60),
            },
        ),
        (
            "preflight missing metadata",
            0,
            json_response(200, &json!({})),
            None,
            GithubFailure::RepositoryBudgetUnreadable,
        ),
        (
            "preflight REST reserve",
            0,
            aggregate_rate_answer(50, 500),
            Some(0),
            GithubFailure::RateLimited {
                reset: Some(RESET_S),
                retry: None,
            },
        ),
        (
            "preflight GraphQL reserve",
            0,
            aggregate_rate_answer(500, 51),
            Some(0),
            GithubFailure::RateLimited {
                reset: Some(RESET_S),
                retry: None,
            },
        ),
    ] {
        let mut answers = aggregate_answers(false);
        answers[at] = reply;
        let count = if label == "preflight REST reserve" {
            1
        } else if label == "preflight GraphQL reserve" {
            5
        } else {
            at + 1
        };
        answers.truncate(count);
        let server = queued_http_server(answers);
        let failure = repositories_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            &aggregate_refs(),
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(failure.repository_index, expected_index, "{label}");
        assert_eq!(failure.failure, expected_reason, "{label}");
        assert_eq!(server.raw_requests().len(), count, "{label}");
    }
    for status in [403, 404, 502, 503] {
        let mut answers = aggregate_answers(true);
        answers[8] = json_response(status, &json!({"message":"SENTINEL-BODY"}));
        let server = queued_http_server(answers);
        let dto = repositories_read_and_merged(
            &client(),
            &server.base,
            &connected_session(),
            &aggregate_refs(),
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(
            dto["reads"][0]["mergedPullRequests"],
            json!({"kind":"unavailable","reason":if matches!(status, 403 | 404) {"access"} else {"read-failed"}}),
            "HTTP {status}"
        );
        assert_eq!(
            dto["reads"][1]["mergedPullRequests"],
            json!({"kind":"read","readCount":0,"totalCount":0,"unlinkedCount":0,"capped":false})
        );
        assert!(dto.get("qualityLimits").is_none());
        assert_eq!(server.raw_requests().len(), 10);
    }
    for header in [
        "x-ratelimit-remaining: invalid",
        "x-ratelimit-reset: -1",
        "x-ratelimit-resource: core",
        "x-ratelimit-remaining: 500\r\nx-ratelimit-remaining: 499",
    ] {
        let mut answers = aggregate_answers(false);
        answers[6] = answers[6].replacen("\r\n", &format!("\r\n{header}\r\n"), 1);
        answers.truncate(7);
        let server = queued_http_server(answers);
        let failure = repositories_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            &aggregate_refs(),
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(failure.repository_index, Some(1));
        assert_eq!(failure.failure, GithubFailure::RepositoryBudgetUnreadable);
        assert_eq!(server.raw_requests().len(), 7);
    }
    let with_closing = |response: &str| {
        let mut body: Value =
            serde_json::from_str(response.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        body["data"]["node"]["issues"]["nodes"][0]["closedByPullRequestsReferences"] = json!({"totalCount":2,"nodes":[
            {"id":"PR_PENDING","number":501,"repository":{"nameWithOwner":"octo-team/a"},"mergedAt":"2026-08-20T12:00:00Z","body":""},
            {"id":"PR_UNMERGED","number":777,"repository":{"nameWithOwner":"octo-team/a"},"mergedAt":null,"body":""}
        ]});
        ok(&body)
    };
    // Every budget-stop kind discards partial permissions and pairs the same sentinel with all members.
    for reason in ["request-cap", "reserve", "rate-limit", "budget-unreadable"] {
        for boundary in [
            "before-permissions",
            "during-permissions",
            "second-core",
            "complete-permissions",
        ] {
            if reason != "request-cap" && matches!(boundary, "second-core" | "complete-permissions")
            {
                continue;
            }
            let during = boundary == "during-permissions";
            let mut answers = aggregate_answers(true);
            answers[5] = with_aggregate_budget(vec![with_closing(&answers[5])]).remove(0);
            let mut refs = aggregate_refs();
            let stop_at;
            if reason == "request-cap" {
                // One shared installation with enough validated inventory pages to reach the cap
                // before permissions, or after its first (incomplete) page.
                refs[1].installation_id = 101;
                let pages = match boundary {
                    "during-permissions" => 96,
                    "second-core" => 98,
                    "complete-permissions" => 95,
                    _ => 97,
                };
                let mut inventory = Vec::new();
                for page in 0..pages {
                    let repositories = if page + 1 == pages {
                        json!([
                            {"node_id":"R_A","full_name":"octo-team/a","private":false,"archived":false,"has_issues":true},
                            {"node_id":"R_B","full_name":"octo-team/b","private":false,"archived":false,"has_issues":true}
                        ])
                    } else {
                        json!([{"node_id":format!("R_PAD_{page}"),"full_name":format!("octo-team/pad-{page}"),
                        "private":false,"archived":false,"has_issues":false}])
                    };
                    let body = json!({"total_count":pages+1,"repositories":repositories});
                    inventory.push(if page + 1 == pages {
                        ok(&body)
                    } else {
                        more(&body)
                    });
                }
                let old = aggregate_member_answers("R_A", "octo-team/a", false);
                let b = aggregate_member_answers("R_B", "octo-team/b", true);
                inventory.push(with_closing(&old[2]));
                if boundary != "second-core" {
                    inventory.push(b[2].clone());
                }
                if during || boundary == "complete-permissions" {
                    inventory.push(more(&installations_body(&[("octo-team", every_grant())])));
                }
                if boundary == "complete-permissions" {
                    inventory.push(ok(&installations_body(&[("other", every_grant())])));
                }
                answers = vec![aggregate_rate_answer(500, 500)];
                answers.extend(with_aggregate_budget(inventory));
                stop_at = 100;
            } else {
                if during {
                    // Valid first permissions page must never escape as a complete grant list.
                    answers[7] = with_aggregate_budget(vec![more(&installations_body(&[(
                        "missing",
                        json!({}),
                    )]))])
                    .remove(0);
                    answers.insert(8, ok(&json!({})));
                }
                let index = if during { 8 } else { 7 };
                answers[index] = match reason {
                    "reserve" => {
                        // The preceding successful answer is retained, then the next request refuses.
                        let prior = index - 1;
                        answers[prior] = answers[prior]
                            .replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
                        String::new()
                    }
                    "rate-limit" => json_response_with_header(
                        429,
                        &format!("x-ratelimit-reset: {RESET_S}\r\nRetry-After: 60"),
                        &json!({"message":"SENTINEL-BODY"}),
                    ),
                    _ => ok(&json!({"installations":[]})),
                };
                stop_at = if reason == "reserve" {
                    index
                } else {
                    index + 1
                };
                answers.truncate(stop_at);
            }
            let server = queued_http_server(answers);
            let result = repositories_read_and_merged(
                &client(),
                &server.base,
                &connected_session(),
                &refs,
                &|_| {},
            )
            .await;
            if boundary == "second-core" {
                let failure = result.unwrap_err();
                assert_eq!(failure.repository_index, Some(1));
                assert_eq!(failure.failure, GithubFailure::RepositoryReadCap);
                assert_eq!(server.raw_requests().len(), 100);
                continue;
            }
            let dto = result.unwrap();
            if boundary == "complete-permissions" {
                for index in 0..2 {
                    assert_eq!(
                        dto["reads"][index]["ciPermissions"],
                        json!({"checksMissing":[],"actionsMissing":[],"statusesMissing":[]})
                    );
                    assert_eq!(
                        dto["qualityLimits"][index]["stages"],
                        if index == 0 {
                            json!(["merged-pulls", "pull-details", "ci"])
                        } else {
                            json!(["merged-pulls"])
                        }
                    );
                }
                assert_eq!(server.raw_requests().len(), 100);
                continue;
            }
            assert_eq!(
                server.raw_requests().len(),
                stop_at,
                "{reason} during={during}"
            );
            for (index, id) in ["R_A", "R_B"].iter().enumerate() {
                assert_eq!(
                    dto["reads"][index]["ciPermissions"],
                    json!({"unreadable":"repository-budget-stopped"}),
                    "{reason} during={during}"
                );
                assert!(dto["reads"][index]["ciBudgetReset"].is_null());
                assert_eq!(
                    dto["reads"][index]["mergedPullRequests"],
                    json!({"kind":"unavailable","reason":"budget"})
                );
                assert_eq!(dto["qualityLimits"][index]["repositoryId"], *id);
                assert_eq!(dto["qualityLimits"][index]["reason"], reason);
                assert_eq!(
                    dto["qualityLimits"][index]["stages"],
                    if index == 0 {
                        json!(["permissions", "merged-pulls", "pull-details", "ci"])
                    } else {
                        json!(["permissions", "merged-pulls"])
                    }
                );
                assert_eq!(
                    dto["qualityLimits"][index]["reset"],
                    if matches!(reason, "reserve" | "rate-limit") {
                        json!(RESET)
                    } else {
                        Value::Null
                    }
                );
                assert_eq!(
                    dto["qualityLimits"][index]["retryAfterSeconds"],
                    if reason == "rate-limit" {
                        json!(60)
                    } else {
                        Value::Null
                    }
                );
            }
            assert_eq!(dto["reads"][0]["issues"].as_array().unwrap().len(), 1);
            assert_eq!(dto["reads"][1]["issues"], json!([]));
            let reviews = &dto["reads"][0]["issues"][0]["closingPrs"]["reviews"];
            assert!(reviews[0]["reverts"].is_null() && reviews[0]["ci"].is_null());
            assert_eq!(reviews[1]["reverts"], json!([]));
            assert!(reviews[1]["ci"].is_null());
            assert!(!dto.to_string().contains("SENTINEL-BODY"));
        }
    }
    // A final permissions page is complete evidence even when its answer spends the reserve.
    let mut answers = aggregate_answers(true);
    answers[7] = answers[7].replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
    answers.truncate(8);
    let server = queued_http_server(answers);
    let dto = repositories_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        &aggregate_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    for index in 0..2 {
        assert_eq!(
            dto["reads"][index]["ciPermissions"],
            json!({"checksMissing":[],"actionsMissing":[],"statusesMissing":[]})
        );
        assert_eq!(
            dto["qualityLimits"][index]["stages"],
            json!(["merged-pulls"])
        );
    }
    assert_eq!(server.raw_requests().len(), 8);
}

#[tokio::test]
async fn repositories_read_cancel_and_supersede_refuse_the_whole_result() {
    for held in [6, 9] {
        for action in ["control", "cancel", "disconnect", "newer"] {
            let server = serve_in_order(aggregate_answers(false), Some(held));
            let state = connected_session();
            let native_client = client();
            let refs = aggregate_refs();
            let report = |_: GithubProjectProgress| {};
            let mut read = Box::pin(repositories_read_and_ci(
                &native_client,
                &server.base,
                &state,
                &refs,
                &report,
                &no_limit_wait,
            ));
            tokio::select! {
                outcome = &mut read => panic!("must reach held core/optional reply {held} for {action}: {:?}",outcome.err()),
                _ = server.wait_received() => {}
            }
            match action {
                "control" => {}
                "cancel" => cancel_project_pull(&state),
                "disconnect" => {
                    disconnect_impl(&state, None);
                }
                "newer" => {
                    let newer = queued_http_server(aggregate_answers(false));
                    let newer_read = repositories_read_and_ci(
                        &native_client,
                        &newer.base,
                        &state,
                        &refs,
                        &report,
                        &no_limit_wait,
                    )
                    .await
                    .unwrap();
                    assert_eq!(newer_read["reads"].as_array().unwrap().len(), 2);
                    assert_eq!(newer.raw_requests().len(), 10);
                    assert!(lock_field(&state.cell).current.is_some());
                }
                _ => unreachable!(),
            }
            server.release();
            let result = read.await;
            if action == "control" {
                assert_eq!(result.unwrap()["reads"].as_array().unwrap().len(), 2);
            } else {
                let failure = result.unwrap_err();
                assert_eq!(
                    failure.repository_index,
                    if held == 6 { Some(1) } else { None }
                );
                assert_eq!(
                    failure.failure,
                    if matches!(action, "cancel" | "disconnect") {
                        GithubFailure::Cancelled
                    } else {
                        GithubFailure::Superseded
                    }
                );
            }
            assert_eq!(
                server.raw_requests().len(),
                if action == "control" { 10 } else { held + 1 }
            );
        }
    }
    for action in ["cancel", "disconnect"] {
        let (answers, first_ci) = ci_order_answers();
        let server = serve_in_order(answers, Some(first_ci));
        let state = connected_session();
        let native_client = client();
        let refs = shared_installation_refs();
        let report = |_: GithubProjectProgress| {};
        let mut read = Box::pin(repositories_read_and_ci(
            &native_client,
            &server.base,
            &state,
            &refs,
            &report,
            &no_limit_wait,
        ));
        tokio::select! {
            outcome = &mut read => panic!("must reach the held CI reply for {action}: {:?}",outcome.err()),
            _ = server.wait_received() => {}
        }
        if action == "cancel" {
            cancel_project_pull(&state);
        } else {
            disconnect_impl(&state, None);
        }
        server.release();
        let failure = read.await.unwrap_err();
        assert_eq!(failure.repository_index, None);
        assert_eq!(failure.failure, GithubFailure::Cancelled);
        assert_eq!(server.raw_requests().len(), first_ci + 1);
    }
    let server = queued_http_server(vec![]);
    let failure = repositories_fetch_impl(
        &client(),
        &server.base,
        &GithubSession::default(),
        &aggregate_refs(),
        &|_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(failure.repository_index, None);
    assert_eq!(failure.failure, GithubFailure::NotConnected);
    assert!(server.raw_requests().is_empty());
}

#[tokio::test]
async fn repository_merged_pull_inventory_is_bounded_and_classifies_current_links() {
    let fixture = repository_fixture();
    let server = queued_http_server(repository_issue_answers(&fixture));
    let read = repository_read_and_ci(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
        &no_limit_wait,
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(
        dto["mergedPullRequests"],
        json!({"kind":"read","readCount":3,"totalCount":3,"unlinkedCount":1,"capped":false})
    );
    assert_eq!(dto["issues"].as_array().unwrap().len(), 13);
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 15);
    for (index, cursor) in [(6, Value::Null), (7, json!("merged-next"))] {
        assert!(raw[index].starts_with("POST /graphql HTTP/1.1"));
        let request: Value = serde_json::from_str(&request_body(&raw[index])).unwrap();
        assert_eq!(
            request["variables"],
            json!({"repositoryId":"R_REPOSITORY","cursor":cursor})
        );
        let query = request["query"].as_str().unwrap();
        for field in [
            "pullRequests(first:100,after:$cursor,states:[MERGED]",
            "orderBy:{field:CREATED_AT,direction:DESC}",
            "closingIssuesReferences(first:1)",
            "id number mergedAt repository{ id nameWithOwner }",
        ] {
            assert!(query.contains(field), "merged inventory requests {field}");
        }
        for forbidden in [
            "body",
            "title",
            "search(",
            "url",
            "timeline",
            "userLinkedOnly",
        ] {
            assert!(
                !query.contains(forbidden),
                "metadata inventory must not request {forbidden}"
            );
        }
    }
    let mut foreign = fixture.clone();
    foreign["graphql"]["merged1"]["data"]["node"]["pullRequests"]["nodes"][0]
        ["closingIssuesReferences"] = json!({"totalCount":1,"nodes":[{"id":"I_FOREIGN_REPOSITORY_99"}],"pageInfo":{"hasNextPage":false,"endCursor":null}});
    let server = queued_http_server(repository_issue_answers(&foreign));
    let read = repository_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(
        read["mergedPullRequests"],
        json!({"kind":"read","readCount":3,"totalCount":3,"unlinkedCount":0,"capped":false}),
        "any visible closing issue, including a foreign repository, makes it linked"
    );
    let mut empty = fixture["graphql"]["merged1"].clone();
    empty["data"]["node"]["pullRequests"] =
        json!({"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}});
    let mut answers = repository_issue_answers(&fixture);
    answers.splice(6..8, [json_response(200, &empty)]);
    let server = queued_http_server(answers);
    let read = repository_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(
        read["mergedPullRequests"],
        json!({"kind":"read","readCount":0,"totalCount":0,"unlinkedCount":0,"capped":false})
    );
    let mut pages = Vec::new();
    for page in 0..10 {
        let mut body = fixture["graphql"]["merged1"].clone();
        let mut nodes = Vec::new();
        for offset in 0..100 {
            let position = page * 100 + offset;
            let mut node =
                fixture["graphql"]["merged1"]["data"]["node"]["pullRequests"]["nodes"][1].clone();
            node["id"] = json!(format!("PR_CAP_{position}"));
            node["number"] = json!(1000 + position);
            // The handwritten cap ledger changes only its first and last checked positions.
            if position == 0 || position == 999 {
                node["closingIssuesReferences"] = json!({"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}});
            }
            nodes.push(node);
        }
        body["data"]["node"]["pullRequests"] = json!({"totalCount":1001,"nodes":nodes,"pageInfo":{"hasNextPage":true,"endCursor":format!("cap-{}", page + 1)}});
        pages.push(json_response(200, &body));
    }
    let mut answers = repository_issue_answers(&fixture);
    answers.splice(6..8, pages);
    let server = queued_http_server(answers);
    let read = repository_read_and_ci(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
        &no_limit_wait,
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(
        dto["mergedPullRequests"],
        json!({"kind":"read","readCount":1000,"totalCount":1001,"unlinkedCount":2,"capped":true})
    );
    assert_eq!(dto["issues"].as_array().unwrap().len(), 13);
    assert!(
        !dto.to_string().contains("PR_CAP_"),
        "inventory nodes never cross the DTO"
    );
    let requests = server.raw_requests();
    assert_eq!(
        requests.len(),
        23,
        "ten metadata requests plus the unchanged linked-evidence reads"
    );
    assert_eq!(
        requests
            .iter()
            .filter(|raw| request_body(raw).contains("pullRequests(first:100"))
            .count(),
        10,
        "no eleventh inventory page"
    );
}

#[tokio::test]
async fn repository_merged_pull_inventory_never_counts_unreadable_links_as_zero() {
    let mut fixture = repository_fixture();
    fixture["graphql"]["merged2"]["data"]["node"]["pullRequests"]["nodes"][0]
        ["closingIssuesReferences"] = Value::Null;
    fixture["graphql"]["merged2"]["errors"] = json!([{"type":"FORBIDDEN","path":["node","pullRequests","nodes",0,"closingIssuesReferences"]}]);
    let server = queued_http_server(repository_issue_answers(&fixture));
    let dto = repository_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(
        dto["mergedPullRequests"],
        json!({"kind":"unavailable","reason":"access"}),
        "a refused later page must discard the whole partial count"
    );
    for case in [
        "access-list",
        "access-types",
        "mixed-access-first",
        "mixed-unknown-first",
        "missing-error-type",
        "nonstring-error-type",
        "nonobject-error",
        "rate-access",
        "errors-not-array",
        "envelope-null",
        "data-null",
        "data-array",
        "null-list",
        "null-links",
        "duplicate-id",
        "duplicate-number",
        "changed-total",
        "cursor-cycle",
        "short-complete",
        "over-total",
        "unsafe-total",
        "unsafe-number",
        "invalid-merge",
        "wrong-repository",
        "wrong-outer-id",
        "missing-outer-name",
        "zero-with-node",
        "positive-without-node",
        "missing-link-id",
        "multiple-links-no-cursor",
        "single-link-next",
        "http-auth",
        "http-forbidden",
        "http-rate",
        "http-server",
    ] {
        let mut changed = repository_fixture();
        let body = &mut changed["graphql"]["merged2"];
        match case {
            "access-list" => {
                body["data"]["node"]["pullRequests"] = Value::Null;
                body["errors"] = json!([{"type":"NOT_FOUND"}]);
            }
            "access-types" => {
                body["errors"] = json!([{"type":"FORBIDDEN"},{"type":"NOT_FOUND"},{"type":"INSUFFICIENT_SCOPES"}])
            }
            "mixed-access-first" => {
                body["errors"] = json!([{"type":"FORBIDDEN","path":["node","pullRequests","nodes",0,"closingIssuesReferences"]},{"type":"SOMETHING_NEW"}])
            }
            "mixed-unknown-first" => {
                body["errors"] = json!([{"type":"SOMETHING_NEW"},{"type":"FORBIDDEN","path":["node","pullRequests","nodes",0,"closingIssuesReferences"]}])
            }
            "missing-error-type" => {
                body["errors"] = json!([{"type":"FORBIDDEN"},{"message":"SENTINEL-BODY"}])
            }
            "nonstring-error-type" => body["errors"] = json!([{"type":"FORBIDDEN"},{"type":1}]),
            "nonobject-error" => body["errors"] = json!([{"type":"FORBIDDEN"},"FORBIDDEN"]),
            "rate-access" => body["errors"] = json!([{"type":"FORBIDDEN"},{"type":"RATE_LIMITED"}]),
            "errors-not-array" => body["errors"] = json!({"type":"FORBIDDEN"}),
            "envelope-null" => *body = Value::Null,
            "data-null" => body["data"] = Value::Null,
            "data-array" => body["data"] = json!([]),
            "null-list" => body["data"]["node"]["pullRequests"] = Value::Null,
            "null-links" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["closingIssuesReferences"] =
                    Value::Null
            }
            "duplicate-id" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["id"] = json!("PR_503")
            }
            "duplicate-number" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["number"] = json!(503)
            }
            "changed-total" => body["data"]["node"]["pullRequests"]["totalCount"] = json!(4),
            "cursor-cycle" => {
                body["data"]["node"]["pullRequests"]["nodes"] = json!([]);
                body["data"]["node"]["pullRequests"]["pageInfo"] =
                    json!({"hasNextPage":true,"endCursor":"merged-next"});
            }
            "short-complete" => body["data"]["node"]["pullRequests"]["nodes"] = json!([]),
            "over-total" => {
                let node = body["data"]["node"]["pullRequests"]["nodes"][0].clone();
                let mut extra = node.clone();
                extra["id"] = json!("PR_EXTRA");
                extra["number"] = json!(900);
                body["data"]["node"]["pullRequests"]["nodes"] = json!([node, extra]);
            }
            "unsafe-total" => {
                body["data"]["node"]["pullRequests"]["totalCount"] = json!(JS_SAFE_INTEGER + 1)
            }
            "unsafe-number" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["number"] =
                    json!(JS_SAFE_INTEGER + 1)
            }
            "invalid-merge" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["mergedAt"] =
                    json!("2026-02-30T12:00:00Z")
            }
            "wrong-repository" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["repository"]["id"] =
                    json!("R_OTHER")
            }
            "wrong-outer-id" => body["data"]["node"]["id"] = json!("R_OTHER"),
            "missing-outer-name" => {
                body["data"]["node"]
                    .as_object_mut()
                    .unwrap()
                    .remove("nameWithOwner");
            }
            "zero-with-node" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["closingIssuesReferences"]
                    ["totalCount"] = json!(0)
            }
            "positive-without-node" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["closingIssuesReferences"]
                    ["nodes"] = json!([])
            }
            "missing-link-id" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["closingIssuesReferences"]
                    ["nodes"][0] = json!({})
            }
            "multiple-links-no-cursor" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["closingIssuesReferences"]
                    ["totalCount"] = json!(2)
            }
            "single-link-next" => {
                body["data"]["node"]["pullRequests"]["nodes"][0]["closingIssuesReferences"]
                    ["pageInfo"] = json!({"hasNextPage":true,"endCursor":"link-next"})
            }
            _ => {}
        }
        let mut answers = repository_issue_answers(&changed);
        if case.starts_with("http-") {
            let status = match case {
                "http-auth" => 401,
                "http-forbidden" => 403,
                "http-rate" => 429,
                _ => 500,
            };
            answers[7] = json_response(status, &json!({}));
        }
        let server = queued_http_server(answers);
        let read = repository_read_and_merged(
            &client(),
            &server.base,
            &connected_session(),
            101,
            "R_REPOSITORY",
            &|_| {},
        )
        .await;
        if matches!(case, "access-list" | "access-types") {
            assert_eq!(
                read.unwrap()["mergedPullRequests"],
                json!({"kind":"unavailable","reason":"access"}),
                "{case}"
            );
        } else {
            let error = read.unwrap_err();
            if matches!(
                case,
                "mixed-access-first"
                    | "mixed-unknown-first"
                    | "missing-error-type"
                    | "nonstring-error-type"
                    | "nonobject-error"
            ) {
                assert_eq!(error, GithubFailure::QueryError, "{case}");
            }
            if matches!(case, "rate-access" | "http-rate") {
                assert!(
                    matches!(error, GithubFailure::RateLimited { .. }),
                    "{case}: {error}"
                );
            }
            assert!(!error.to_string().contains("SENTINEL-BODY"));
            assert_eq!(
                server.raw_requests().len(),
                8,
                "{case}: reject before linked evidence"
            );
        }
    }
}

#[tokio::test]
async fn repository_pr_evidence_reuses_project_policy_and_refuses_corruption() {
    let fixture = repository_fixture();
    for corrupt in [Value::Null, json!({"totalCount":0,"nodes":[null]})] {
        let mut broken = fixture.clone();
        broken["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"][0]
            ["closedByPullRequestsReferences"] = corrupt;
        let server = queued_http_server(repository_issue_answers(&broken));
        assert!(
            repository_fetch_impl(
                &client(),
                &server.base,
                &connected_session(),
                101,
                "R_REPOSITORY",
                &|_| {}
            )
            .await
            .is_err(),
            "malformed linked evidence must reject the whole read"
        );
    }
    let server = queued_http_server(repository_issue_answers(&fixture));
    let read = repository_read_and_ci(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
        &no_limit_wait,
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(dto["ciPermissions"], fixture["metricRead"]["ciPermissions"]);
    for number in [1, 61, 69] {
        let actual = dto["issues"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["number"] == number)
            .unwrap();
        let expected = fixture["metricRead"]["issues"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["number"] == number)
            .unwrap();
        assert_eq!(actual["closingPrs"], expected["closingPrs"]);
    }
    assert!(!dto.to_string().contains("SENTINEL-BODY") && !dto.to_string().contains(TOKEN));
    assert!(!dto.to_string().contains("SYNTHETIC linked change"));
    let requests = server.raw_requests();
    assert_eq!(requests.len(), 15);
    let batch: Value = serde_json::from_str(&request_body(&requests[8])).unwrap();
    assert_eq!(
        batch["variables"]["ids"],
        json!(["PR_501", "PR_502"]),
        "a shared closing PR is read once"
    );
    assert!(requests[5].starts_with("GET /user/installations?"));
    assert!(requests[9].starts_with("GET /repos/octo-team/flow/actions/runs?"));
    assert!(requests.iter().all(|r| !r.contains("evil.invalid")));
    // A closing pull request counted and hidden with no error leaves that issue unreadable.
    let mut hidden = fixture.clone();
    hidden["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["number"] == 1)
        .unwrap()["closedByPullRequestsReferences"] = json!({"totalCount":1,"nodes":[]});
    let mut answers = repository_issue_answers(&hidden);
    // The core fetch ends at the permission list.
    answers.truncate(6);
    let server = queued_http_server(answers);
    let read = repository_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    let first = dto["issues"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["number"] == 1)
        .unwrap();
    assert_eq!(first.get("closingPrs"), Some(&Value::Null));
    assert_eq!(server.raw_requests().len(), 6);
    for case in [
        "conflicting-copy",
        "duplicate-reference",
        "missing-body",
        "unreadable",
        "capped",
        "revert-unreadable",
        "revert-capped",
        "checks",
        "statuses",
        "installations",
        "budget",
        "auth",
    ] {
        let mut changed = fixture.clone();
        let nodes = changed["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"]
            .as_array_mut()
            .unwrap();
        let first = nodes.iter().position(|n| n["number"] == 1).unwrap();
        match case {
            "conflicting-copy" => {
                let target = nodes.iter_mut().find(|node| node["number"] == 61).unwrap();
                target["closedByPullRequestsReferences"]["nodes"][0]["body"] = json!("Review: tier=code rounds=3 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0");
            }
            "duplicate-reference" => {
                let pr = nodes[first]["closedByPullRequestsReferences"]["nodes"][0].clone();
                nodes[first]["closedByPullRequestsReferences"] =
                    json!({"totalCount":2,"nodes":[pr.clone(),pr]});
            }
            "missing-body" => {
                nodes[first]["closedByPullRequestsReferences"]["nodes"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("body");
            }
            "unreadable" => {
                nodes[first]["closedByPullRequestsReferences"] = Value::Null;
                changed["graphql"]["issues1"]["errors"] = json!([{"type":"FORBIDDEN","path":["node","issues","nodes",first,"closedByPullRequestsReferences"]}]);
            }
            "capped" => {
                let mut refs = vec![];
                for number in 600..610 {
                    refs.push(json!({"id":format!("PR_{number}"),"number":number,"repository":{"nameWithOwner":"octo-team/flow"},"mergedAt":null,"body":""}));
                }
                nodes[first]["closedByPullRequestsReferences"] =
                    json!({"totalCount":11,"nodes":refs});
            }
            "revert-unreadable" => {
                changed["graphql"]["linkedPulls"]["data"]["nodes"][0]["crossRefs"]["nodes"] =
                    json!([{"source":null}]);
                changed["graphql"]["linkedPulls"]["errors"] =
                    json!([{"type":"FORBIDDEN","path":["nodes",0,"crossRefs","nodes",0,"source"]}]);
            }
            "revert-capped" => {
                changed["graphql"]["linkedPulls"]["data"]["nodes"][0]["crossRefs"]["pageInfo"]
                    ["hasNextPage"] = json!(true)
            }
            _ => {}
        }
        let mut answers = repository_issue_answers(&changed);
        match case {
            "checks" | "statuses" => {
                let mut grants = every_grant();
                grants.as_object_mut().unwrap().remove(if case == "checks" {
                    "checks"
                } else {
                    "statuses"
                });
                answers[5] = json_response(200, &installations_body(&[("octo-team", grants)]));
                answers.truncate(9);
            }
            "installations" => {
                answers[5] = json_response(403, &json!({}));
                answers.truncate(9);
            }
            "budget" => {
                answers.truncate(9);
                for _ in 0..4 {
                    answers.push(rate_limited(RESET_S));
                }
            }
            "auth" => {
                answers[9] = json_response(401, &json!({}));
                answers.truncate(10);
            }
            _ => {}
        }
        let server = queued_http_server(answers);
        let session = connected_session();
        let waits = Mutex::new(Vec::new());
        let result = repository_read_and_ci(
            &client(),
            &server.base,
            &session,
            101,
            "R_REPOSITORY",
            &|_| {},
            &|wait| record_wait(&waits, wait),
        )
        .await;
        assert_eq!(
            lock_field(&waits).clone(),
            if case == "budget" {
                vec![Duration::ZERO; 3]
            } else {
                Vec::new()
            },
            "{case}"
        );
        if matches!(
            case,
            "conflicting-copy" | "duplicate-reference" | "missing-body" | "auth"
        ) {
            assert!(result.is_err(), "{case} rejects the whole read");
            continue;
        }
        let dto = serde_json::to_value(result.unwrap_or_else(|e| panic!("{case}: {e}"))).unwrap();
        let first = dto["issues"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["number"] == 1)
            .unwrap();
        match case {
            "unreadable" => assert!(first["closingPrs"].is_null(), "{case}"),
            "capped" => assert_eq!(first["closingPrs"]["capped"], true),
            "revert-unreadable" => {
                assert!(first["closingPrs"]["reviews"][0]["reverts"].is_null())
            }
            "revert-capped" => {
                assert_eq!(first["closingPrs"]["reviews"][0]["revertsCapped"], true)
            }
            "checks" | "statuses" | "installations" => {
                assert!(first["closingPrs"]["reviews"][0]["ci"].is_null());
                assert_eq!(first["closingPrs"]["reviews"][0]["review"]["rounds"], 2);
                assert_eq!(server.raw_requests().len(), 9);
                if case != "installations" {
                    assert_eq!(
                        dto["ciPermissions"][if case == "checks" {
                            "checksMissing"
                        } else {
                            "statusesMissing"
                        }],
                        json!(["octo-team"])
                    );
                }
            }
            "budget" => {
                assert_eq!(dto["ciBudgetReset"], RESET);
                assert_eq!(
                    first["closingPrs"]["reviews"][0]["ci"],
                    budget_exhausted(RESET)
                );
                assert_eq!(server.raw_requests().len(), 13);
            }
            _ => unreachable!(),
        }
        assert!(
            pending_ids(&session).is_none(),
            "repository reads never schedule CI retries"
        );
    }
    let server = serve_in_order(repository_issue_answers(&fixture), Some(9));
    let session = Arc::new(connected_session());
    let pulling = Arc::clone(&session);
    let base = server.base.clone();
    let pull = tokio::spawn(async move {
        repository_read_and_ci(
            &client(),
            &base,
            &pulling,
            101,
            "R_REPOSITORY",
            &|_| {},
            &no_limit_wait,
        )
        .await
    });
    server.wait_received().await;
    cancel_project_pull(&session);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Cancelled));
    assert_eq!(server.raw_requests().len(), 10);
}

#[tokio::test]
async fn repository_read_uses_only_the_selected_inventory_identity() {
    let fixture = repository_fixture();
    let mut empty = fixture["graphql"]["issues1"].clone();
    empty["data"]["node"]["issues"] = json!({
        "totalCount":0,"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]
    });
    let mut answers = selected_repository_answers(&fixture);
    answers.push(json_response(200, &empty));
    answers.push(json_response(
        200,
        &installations_body(&[("octo-team", every_grant())]),
    ));
    for key in ["merged1", "merged2"] {
        answers.push(json_response(200, &fixture["graphql"][key]));
    }
    let server = queued_http_server(answers);
    let dto = repository_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .expect("the fresh granted identity must read successfully");
    assert_eq!(dto["repository"], fixture["repository"]);
    assert_eq!(dto["issues"], json!([]));
    assert!(github_instant(&dto["readAt"]).is_some());
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 6);
    assert!(
        raw[0].starts_with("GET /user/installations/101/repositories?per_page=100&page=1 HTTP/1.1")
    );
    assert!(
        raw[1].starts_with("GET /user/installations/101/repositories?per_page=100&page=2 HTTP/1.1")
    );
    assert!(raw[2].starts_with("POST /graphql HTTP/1.1"));
    let body: Value = serde_json::from_str(&request_body(&raw[2])).unwrap();
    assert_eq!(
        body["variables"],
        json!({"repositoryId":"R_REPOSITORY","cursor":null})
    );
    let query = body["query"].as_str().unwrap();
    for field in [
        "node(id:$repositoryId)",
        "... on Repository",
        "id nameWithOwner",
        "issues(first:100",
        "states:[OPEN,CLOSED]",
        "orderBy:{field:CREATED_AT,direction:ASC}",
        "createdAt updatedAt closedAt state stateReason",
        "issueType{ name }",
        "subIssuesSummary{ total }",
        "labels(first:100",
        "closedByPullRequestsReferences(first:10,includeClosedPrs:true)",
        "mergedAt body",
        "totalCount pageInfo{ hasNextPage endCursor }",
    ] {
        assert!(query.contains(field), "query must request {field}");
    }
    for forbidden in ["timeline", "ProjectV2", "search(", "url"] {
        assert!(!query.contains(forbidden), "not requested: {forbidden}");
    }
    assert_eq!(
        query.matches("body").count(),
        1,
        "only the closing pull request body is requested"
    );
    assert!(raw
        .iter()
        .all(|r| !r.contains("evil.invalid") && r.contains(&format!("Bearer {TOKEN}"))));
    for (installation, id) in [
        (0, "R_REPOSITORY"),
        (JS_SAFE_INTEGER + 1, "R_REPOSITORY"),
        (101, ""),
        (101, " https://evil.invalid/r"),
        (101, "octo-team/../flow"),
    ] {
        let server = queued_http_server(vec![]);
        assert_eq!(
            repository_fetch_impl(
                &client(),
                &server.base,
                &connected_session(),
                installation,
                id,
                &|_| {}
            )
            .await
            .unwrap_err(),
            GithubFailure::BadRepositoryRef
        );
        assert!(server.raw_requests().is_empty());
    }
    for id in ["R_UNGRANTED", "R_DISABLED"] {
        let server = queued_http_server(selected_repository_answers(&fixture));
        let error = repository_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            101,
            id,
            &|_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(
            error,
            if id == "R_DISABLED" {
                GithubFailure::RepositoryIssuesDisabled
            } else {
                GithubFailure::RepositoryUnreadable
            }
        );
        assert_eq!(server.raw_requests().len(), 2);
    }
    for field in ["id", "nameWithOwner"] {
        let mut wrong = empty.clone();
        wrong["data"]["node"][field] = json!("wrong");
        let mut answers = selected_repository_answers(&fixture);
        answers.push(json_response(200, &wrong));
        let server = queued_http_server(answers);
        assert_eq!(
            repository_fetch_impl(
                &client(),
                &server.base,
                &connected_session(),
                101,
                "R_REPOSITORY",
                &|_| {}
            )
            .await
            .unwrap_err(),
            GithubFailure::InconsistentInventory
        );
        assert_eq!(server.raw_requests().len(), 3);
    }
}

// The merged read and then the CI read the page starts once stage one answers, each folded
// into the read's JSON as the page folds it, so assertions written against a whole read still
// judge it.
async fn finish_repository_ci<'w>(
    client: &'w reqwest::Client,
    base: &'w str,
    state: &'w GithubSession,
    dto: Value,
    limit_wait: &'w LimitWait<'w>,
) -> Result<Value, GithubFailure> {
    let mut dto = finish_repository_merged(client, base, state, dto).await?;
    let owed: std::collections::BTreeSet<String> = read_members(&mut dto)
        .into_iter()
        .flat_map(|member| {
            member_reviews(member)
                .filter(|review| review["ci"] == ci_kind("notread"))
                .map(|review| review["id"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        })
        .collect();
    if owed.is_empty() {
        assert!(lock_field(&state.repository_ci_pending).is_none());
        return Ok(dto);
    }
    let answer = serde_json::to_value(
        repository_ci_fetch_impl(
            client,
            base,
            state,
            None,
            &|_| {},
            LimitClock::real(limit_wait),
            1,
        )
        .await?,
    )
    .unwrap();
    let updates: std::collections::BTreeMap<String, Value> = answer["updates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|update| (update["id"].as_str().unwrap().into(), update["ci"].clone()))
        .collect();
    assert_eq!(answer["updates"].as_array().unwrap().len(), owed.len());
    assert!(owed.iter().eq(updates.keys()));
    let repositories = answer["repositories"].as_array().unwrap();
    for member in read_members(&mut dto) {
        for review in member_reviews(member) {
            if let Some(ci) = updates.get(review["id"].as_str().unwrap()) {
                review["ci"] = ci.clone();
            }
        }
        let settled = repositories
            .iter()
            .find(|settled| settled["repositoryId"] == member["repository"]["id"])
            .unwrap();
        member["ciBudgetReset"] = settled["ciBudgetReset"].clone();
    }
    replace_quality_limits(&mut dto, &answer);
    assert!(!dto.to_string().contains("notread"));
    Ok(dto)
}

async fn repository_read_and_ci<'w>(
    client: &'w reqwest::Client,
    base: &'w str,
    state: &'w GithubSession,
    installation_id: u64,
    repository_id: &str,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
    limit_wait: &'w LimitWait<'w>,
) -> Result<Value, GithubFailure> {
    let read = repository_fetch_impl(
        client,
        base,
        state,
        installation_id,
        repository_id,
        on_progress,
    )
    .await?;
    finish_repository_ci(
        client,
        base,
        state,
        serde_json::to_value(read).unwrap(),
        limit_wait,
    )
    .await
}

async fn repositories_read_and_ci<'w>(
    client: &'w reqwest::Client,
    base: &'w str,
    state: &'w GithubSession,
    repositories: &[GithubRepositoryRef],
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
    limit_wait: &'w LimitWait<'w>,
) -> Result<Value, GithubRepositoriesFailure> {
    let read = repositories_fetch_impl(client, base, state, repositories, on_progress).await?;
    Ok(finish_repository_ci(
        client,
        base,
        state,
        serde_json::to_value(read).unwrap(),
        limit_wait,
    )
    .await?)
}

async fn repositories_read_and_merged(
    client: &reqwest::Client,
    base: &str,
    state: &GithubSession,
    repositories: &[GithubRepositoryRef],
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<Value, GithubRepositoriesFailure> {
    let read = repositories_fetch_impl(client, base, state, repositories, on_progress).await?;
    Ok(finish_repository_merged(client, base, state, serde_json::to_value(read).unwrap()).await?)
}

fn shared_installation_refs() -> Vec<GithubRepositoryRef> {
    let mut refs = aggregate_refs();
    refs[1].installation_id = 101;
    refs
}

// Two members reading one installation. By hand, newest merge first with a tie on the merge
// going to the higher number and then the first repository: a#503, b#503, a#502, b#504, a#501.
// The second member's issue also closes a#502, which is read once. Returns the answers and the
// index of the first CI answer: without the Actions read each pull request's first request
// names its number, then its check runs and statuses.
fn ci_order_answers() -> (Vec<String>, usize) {
    let pull = |id: &str, number: u64, name: &str, merged_at: &str| {
        json!({"id":id,"number":number,"repository":{"nameWithOwner":name},
            "mergedAt":merged_at,"body":""})
    };
    let a501 = pull("PR_A501", 501, "octo-team/a", "2026-08-10T12:00:00Z");
    let a502 = pull("PR_A502", 502, "octo-team/a", "2026-08-12T12:00:00Z");
    let a503 = pull("PR_A503", 503, "octo-team/a", "2026-08-12T12:00:00Z");
    let b504 = pull("PR_B504", 504, "octo-team/b", "2026-08-11T12:00:00Z");
    let b503 = pull("PR_B503", 503, "octo-team/b", "2026-08-12T12:00:00Z");
    let body = |response: &str| {
        serde_json::from_str::<Value>(response.split("\r\n\r\n").nth(1).unwrap()).unwrap()
    };
    let member = |id: &str, name: &str, closing: Vec<&Value>| {
        let mut issues = body(&aggregate_member_answers(id, name, false)[2]);
        issues["data"]["node"]["issues"]["nodes"][0]["closedByPullRequestsReferences"] =
            json!({"totalCount":closing.len(),"nodes":closing});
        ok(&issues)
    };
    let merged_summary =
        |id: &str, name: &str| aggregate_member_answers(id, name, false)[3].clone();
    let details: Vec<Value> = ["PR_A501", "PR_A502", "PR_A503", "PR_B504", "PR_B503"]
        .iter()
        .map(|id| {
            let mut node =
                repository_fixture()["graphql"]["linkedPulls"]["data"]["nodes"][0].clone();
            node["id"] = json!(id);
            node["headRefOid"] = json!(OID_110);
            node["crossRefs"] = json!({"nodes":[],"pageInfo":{"hasNextPage":false}});
            node
        })
        .collect();
    let mut members = vec![
        ok(&json!({"total_count":2,"repositories":[
            {"node_id":"R_A","full_name":"octo-team/a","private":false,"archived":false,"has_issues":true},
            {"node_id":"R_B","full_name":"octo-team/b","private":false,"archived":false,"has_issues":true}
        ]})),
        member("R_A", "octo-team/a", vec![&a501, &a502, &a503]),
        member("R_B", "octo-team/b", vec![&b504, &b503, &a502]),
        ok(&installations_body(&[(
            "octo-team",
            json!({"checks":"read","statuses":"read"}),
        )])),
        merged_summary("R_A", "octo-team/a"),
        merged_summary("R_B", "octo-team/b"),
        ok(&json!({"data":{"nodes":details}})),
    ];
    let first_ci = members.len() + 1;
    for _ in 0..5 {
        members.extend([
            ok(&commits(&[OID_110.into()])),
            no_check_runs(),
            no_statuses(),
        ]);
    }
    let mut answers = vec![aggregate_rate_answer(500, 500)];
    answers.extend(with_aggregate_budget(members));
    (answers, first_ci)
}

fn update_ids(answer: &Value) -> Vec<&str> {
    answer["updates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|update| update["id"].as_str().unwrap())
        .collect()
}

#[tokio::test]
async fn a_repository_read_sends_no_ci_request_and_marks_routed_pull_requests_not_read() {
    let fixture = repository_fixture();
    let server = queued_http_server(repository_issue_answers(&fixture));
    let state = connected_session();
    let mut dto = repository_read_and_merged(
        &client(),
        &server.base,
        &state,
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    // Everything up to and including the merged read's detail batch, and no CI list after it.
    let lines = request_lines(&server);
    assert_eq!(lines.len(), 9, "{lines:?}");
    assert!(lines[5].starts_with("GET /user/installations?"));
    assert!(dto["ciBudgetReset"].is_null());
    let mut owed = Vec::new();
    for review in member_reviews(&mut dto) {
        if review["mergedAt"].is_null() {
            assert!(review["ci"].is_null(), "{review}");
        } else {
            assert_eq!(review["ci"], ci_kind("notread"), "{review}");
            owed.push(review["id"].as_str().unwrap().to_string());
        }
    }
    owed.sort();
    owed.dedup();
    assert_eq!(owed, ["PR_501", "PR_502"]);

    // An account withholding the read is not owed one, today's absent verdict.
    let mut grants = every_grant();
    grants.as_object_mut().unwrap().remove("checks");
    let mut answers = repository_issue_answers(&fixture);
    answers[5] = json_response(200, &installations_body(&[("octo-team", grants)]));
    let server = queued_http_server(answers);
    let state = connected_session();
    let mut dto = repository_read_and_merged(
        &client(),
        &server.base,
        &state,
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(server.raw_requests().len(), 9);
    assert!(member_reviews(&mut dto).all(|review| review["ci"].is_null()));
    assert!(lock_field(&state.repository_ci_pending).is_none());

    let (answers, first_ci) = ci_order_answers();
    let server = queued_http_server(answers);
    let state = connected_session();
    let mut dto = repositories_read_and_merged(
        &client(),
        &server.base,
        &state,
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    assert_eq!(server.raw_requests().len(), first_ci);
    let reads = read_members(&mut dto);
    assert_eq!(reads.len(), 2);
    for member in reads {
        assert!(member_reviews(member).all(|review| review["ci"] == ci_kind("notread")));
        assert!(member["ciBudgetReset"].is_null());
    }
    assert!(dto.get("qualityLimits").is_none());
}

#[tokio::test]
async fn repository_ci_reads_only_merges_in_the_last_thirty_days() {
    use crate::github::test_support::{
        ci_window_cache, ci_window_read_at, ci_window_server, CI_FUTURE, CI_OLD,
    };

    let tmp = TempDir::new("repository-ci-window");
    let cache = ci_window_cache(&tmp, "PR_502", "PR_505");
    let read_at = ci_window_read_at();
    let outside = json!({"kind":"outsidewindow","readAt":read_at});
    for all_old in [false, true] {
        let mut fixture = repository_fixture();
        let graphql = &mut fixture["graphql"];
        let merge = |at: &str| json!(if all_old { CI_OLD } else { at });
        // Two issues link to #501. Its first eligible second must be read only once.
        for issue in &mut graphql["issues1"]["data"]["node"]["issues"]["nodes"]
            .as_array_mut()
            .unwrap()[..2]
        {
            issue["closedByPullRequestsReferences"]["nodes"][0]["mergedAt"] =
                merge("2026-08-02T00:00:00Z");
        }
        let links = &mut graphql["issues2"]["data"]["node"]["issues"]["nodes"][2]
            ["closedByPullRequestsReferences"];
        links["nodes"][0]["mergedAt"] = json!(CI_OLD);
        for (number, at) in [
            (504, merge(&read_at)),
            (505, merge(CI_FUTURE)),
            (506, Value::Null),
        ] {
            links["nodes"].as_array_mut().unwrap().push(json!({
                "id":format!("PR_{number}"), "number":number, "mergedAt":at,
                "repository":{"nameWithOwner":"octo-team/flow"}, "body":""
            }));
        }
        links["totalCount"] = json!(4);
        let details = graphql["linkedPulls"]["data"]["nodes"]
            .as_array_mut()
            .unwrap();
        for number in [504, 505] {
            let mut pull = details[0].clone();
            pull["id"] = json!(format!("PR_{number}"));
            pull["headRefName"] = json!(format!("change-{number}"));
            pull["headRefOid"] = json!(format!("{number}{}", "0".repeat(37)));
            details.push(pull);
        }
        for pull in details {
            pull["createdAt"] = json!("2026-07-31T09:00:00Z");
        }
        let server = ci_window_server(repository_issue_answers(&fixture), 9, all_old);
        let state = connected_session();
        let mut read = repository_read_and_merged(
            &client(),
            &server.base,
            &state,
            101,
            "R_REPOSITORY",
            &|_| {},
        )
        .await
        .unwrap();
        let old = member_reviews(&mut read)
            .find(|pr| pr["id"] == "PR_502")
            .unwrap();
        assert_eq!(old["review"], json!({"kind":"recorded","rounds":1}));
        assert_eq!(old["reverts"][0]["id"], "PR_503");
        if all_old {
            assert!(lock_field(&state.repository_ci_pending).is_none());
            assert_eq!(rest_ci_reads(&server), 0);
        } else {
            let (result, batches) = repository_ci_with(
                &client(),
                &server.base,
                &state,
                Some(&cache),
                &no_limit_wait,
                1,
            )
            .await;
            let detail = repository_ci_detail(&result);
            let answer = serde_json::to_value(result.unwrap()).unwrap();
            let requests = request_lines(&server);
            assert_eq!(rest_ci_reads(&server), 6);
            assert!(requests[9].contains("branch=change-504"));
            assert!(requests[12].contains("branch=feature%2Fexport-csv"));
            assert_eq!(update_ids(&answer), ["PR_504", "PR_501"]);
            assert_eq!(
                batches,
                ["PR_504", "PR_501"].map(|id| json!([{"id":id,"ci":ci_kind("nochecks")}]))
            );
            assert_eq!(read_count(&detail, "ci_cached"), 0);
            assert!(lock_field(&state.repository_ci_pending).is_none());
        }
        for pr in member_reviews(&mut read) {
            let expected = match pr["id"].as_str().unwrap() {
                "PR_506" => Value::Null,
                "PR_501" | "PR_504" if !all_old => ci_kind("notread"),
                _ => outside.clone(),
            };
            assert_eq!(pr["ci"], expected, "{pr}");
        }
    }
}

#[tokio::test]
async fn repository_ci_read_goes_newest_merged_first_across_members_with_a_fixed_tie_break() {
    let (answers, first_ci) = ci_order_answers();
    let server = queued_http_server(answers);
    let state = connected_session();
    repositories_read_and_merged(
        &client(),
        &server.base,
        &state,
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let answer = serde_json::to_value(
        repository_ci_fetch_impl(
            &client(),
            &server.base,
            &state,
            None,
            &|_| {},
            LimitClock::real(&no_limit_wait),
            1,
        )
        .await
        .map_err(|e| e.to_string())
        .unwrap(),
    )
    .unwrap();
    let pulls: Vec<String> = request_lines(&server)[first_ci..]
        .iter()
        .filter(|line| line.contains("/pulls/"))
        .map(|line| {
            let path = line.split_whitespace().nth(1).unwrap();
            path.split('?').next().unwrap().to_string()
        })
        .collect();
    assert_eq!(
        pulls,
        [
            "/repos/octo-team/a/pulls/503/commits",
            "/repos/octo-team/b/pulls/503/commits",
            "/repos/octo-team/a/pulls/502/commits",
            "/repos/octo-team/b/pulls/504/commits",
            "/repos/octo-team/a/pulls/501/commits",
        ]
    );
    assert_eq!(
        update_ids(&answer),
        ["PR_A503", "PR_B503", "PR_A502", "PR_B504", "PR_A501"]
    );
    assert_eq!(server.raw_requests().len(), first_ci + 15);
}

#[tokio::test]
async fn repository_ci_read_hands_each_result_on_and_returns_them_all() {
    let fixture = repository_fixture();
    let server = queued_http_server(repository_issue_answers(&fixture));
    let state = connected_session();
    repository_read_and_merged(
        &client(),
        &server.base,
        &state,
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    // The engineering flow read that runs between the two takes the floor and leaves it.
    start_project_pull(&state);
    let batches = Mutex::new(Vec::new());
    let answer = repository_ci_fetch_impl(
        &client(),
        &server.base,
        &state,
        None,
        &|updates| {
            lock_field(&batches).push(serde_json::to_value(updates).unwrap());
        },
        LimitClock::real(&no_limit_wait),
        1,
    )
    .await
    .map_err(|e| e.to_string())
    .unwrap();
    // By hand from the fixture: #502 has no failed commit, #501 has one, and both went green.
    let read_502 = json!({"id":"PR_502","ci":counted(0, true)});
    let read_501 = json!({"id":"PR_501","ci":counted(1, true)});
    assert_eq!(
        lock_field(&batches).clone(),
        [json!([read_502]), json!([read_501])]
    );
    assert_eq!(
        serde_json::to_value(answer).unwrap(),
        json!({
            "repositories":[{"repositoryId":"R_REPOSITORY","ciBudgetReset":null}],
            "qualityLimits":[],
            "updates":[read_502, read_501]
        })
    );

    // A batch cannot set a member's reset, so a budget verdict comes only with the answer.
    let mut answers = repository_issue_answers(&fixture);
    answers.truncate(12);
    // The limit is served for the first try and all three retries; the fourth settles it.
    for _ in 0..4 {
        answers.push(rate_limited(RESET_S));
    }
    // Scripted, so a read after the limit would be answered rather than refused.
    answers.push(ok(&runs(vec![])));
    let server = queued_http_server(answers);
    let state = connected_session();
    repository_read_and_merged(
        &client(),
        &server.base,
        &state,
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    let batches = Mutex::new(Vec::new());
    let waits = Mutex::new(Vec::new());
    let answer = repository_ci_fetch_impl(
        &client(),
        &server.base,
        &state,
        None,
        &|updates| {
            lock_field(&batches).push(serde_json::to_value(updates).unwrap());
        },
        LimitClock::real(&|wait| record_wait(&waits, wait)),
        1,
    )
    .await
    .map_err(|e| e.to_string())
    .unwrap();
    assert_eq!(lock_field(&batches).clone(), [json!([read_502])]);
    assert_eq!(lock_field(&waits).clone(), [Duration::ZERO; 3]);
    assert_eq!(
        serde_json::to_value(answer).unwrap(),
        json!({
            "repositories":[{"repositoryId":"R_REPOSITORY","ciBudgetReset":RESET}],
            "qualityLimits":[],
            "updates":[read_502, {"id":"PR_501","ci":budget_exhausted(RESET)}]
        })
    );
    assert_eq!(server.raw_requests().len(), 16, "nothing after the limit");
}

#[tokio::test]
async fn a_dropped_connection_fails_the_repository_ci_read_as_a_network_error() {
    // The server has no answers left once the merged read is done, so every CI request drops.
    let (mut answers, first_ci) = ci_order_answers();
    answers.truncate(first_ci);
    let server = queued_http_server(answers);
    let state = connected_session();
    repositories_read_and_merged(
        &client(),
        &server.base,
        &state,
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let result = repository_ci_fetch_impl(
        &client(),
        &server.base,
        &state,
        None,
        &|_| {},
        LimitClock::real(&no_limit_wait),
        1,
    )
    .await;
    assert_eq!(result.err(), Some(GithubFailure::NetworkError));
}

#[tokio::test]
async fn repository_ci_read_keeps_the_combined_budget_and_reports_its_limits() {
    // The merged read's last answer spends the reserve, so the CI read starts stopped.
    let (mut answers, first_ci) = ci_order_answers();
    answers[first_ci - 1] =
        answers[first_ci - 1].replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
    let server = queued_http_server(answers);
    let state = connected_session();
    let read = repositories_read_and_merged(
        &client(),
        &server.base,
        &state,
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    assert!(read.get("qualityLimits").is_none());
    let batches = Mutex::new(0);
    let answer = serde_json::to_value(
        repository_ci_fetch_impl(
            &client(),
            &server.base,
            &state,
            None,
            &|_| {
                *lock_field(&batches) += 1;
            },
            LimitClock::real(&no_limit_wait),
            CI_LANES,
        )
        .await
        .map_err(|e| e.to_string())
        .unwrap(),
    )
    .unwrap();
    assert_eq!(server.raw_requests().len(), first_ci, "no request is sent");
    assert_eq!(*lock_field(&batches), 0);
    assert_eq!(
        answer["updates"],
        json!(["PR_A503", "PR_B503", "PR_A502", "PR_B504", "PR_A501"]
            .map(|id| json!({"id":id,"ci":budget_exhausted(RESET)})))
    );
    assert_eq!(
        answer["repositories"],
        json!([
            {"repositoryId":"R_A","ciBudgetReset":RESET},
            {"repositoryId":"R_B","ciBudgetReset":RESET}
        ])
    );
    assert_eq!(
        answer["qualityLimits"],
        json!(["R_A", "R_B"].map(|id| json!({
            "repositoryId":id,"reason":"reserve","stages":["ci"],
            "reset":RESET,"retryAfterSeconds":null
        })))
    );
    assert!(lock_field(&state.repository_ci_pending).is_none());
}

// The two merged pull requests of the repository fixture as the payload holds them once
// their verdicts are read.
fn pr502_entry() -> Value {
    json!({
        "merged_at": "2026-08-12T12:00:00Z",
        "ci": { "kind": "counted", "failed_heads": 0, "green": true }
    })
}

fn pr501_entry() -> Value {
    json!({
        "merged_at": "2026-08-10T12:00:00Z",
        "ci": { "kind": "counted", "failed_heads": 1, "green": true }
    })
}

fn repository_ci_entries() -> Value {
    json!({ "PR_502": pr502_entry(), "PR_501": pr501_entry() })
}

// By hand from the fixture: #502 has no failed commit, #501 has one, and both went green.
fn repository_ci_batches() -> Vec<Value> {
    vec![
        json!([{"id":"PR_502","ci":counted(0, true)}]),
        json!([{"id":"PR_501","ci":counted(1, true)}]),
    ]
}

fn repository_ci_answer() -> Value {
    json!({
        "repositories":[{"repositoryId":"R_REPOSITORY","ciBudgetReset":null}],
        "qualityLimits":[],
        "updates":[
            {"id":"PR_502","ci":counted(0, true)},
            {"id":"PR_501","ci":counted(1, true)}
        ]
    })
}

async fn read_repository_owing_ci(base: &str, state: &GithubSession) {
    repository_read_and_merged(&client(), base, state, 101, "R_REPOSITORY", &|_| {})
        .await
        .expect("the repository loads");
}

// One repository CI read of `lanes` pull requests at once, with the batches it handed the page.
async fn repository_ci_with<'w>(
    client: &'w reqwest::Client,
    base: &'w str,
    state: &'w GithubSession,
    ci_cache: Option<&Path>,
    limit_wait: &'w LimitWait<'w>,
    lanes: usize,
) -> (Result<GithubRepositoryCiRead, GithubFailure>, Vec<Value>) {
    let batches = Mutex::new(Vec::new());
    let read = repository_ci_fetch_impl(
        client,
        base,
        state,
        ci_cache,
        &|updates| {
            lock_field(&batches).push(serde_json::to_value(updates).unwrap());
        },
        LimitClock::real(limit_wait),
        lanes,
    )
    .await;
    (read, batches.into_inner().unwrap())
}

#[tokio::test]
async fn a_second_repository_load_sends_no_ci_request_and_gives_the_same_results() {
    let fixture = repository_fixture();
    let tmp = TempDir::new("ci-cache-repository-second-load");
    let path = ci_cache_in(&tmp);
    write_row(
        &path,
        "ci",
        &ci_cache_body(LOGIN, &[], json!({ "PR_other": other_entry() })),
    );
    let state = connected_session();
    let first = queued_http_server(repository_issue_answers(&fixture));
    read_repository_owing_ci(&first.base, &state).await;
    let (read, batches) = repository_ci_with(
        &client(),
        &first.base,
        &state,
        Some(&path),
        &no_limit_wait,
        1,
    )
    .await;
    let detail = repository_ci_detail(&read);
    assert_eq!(read_count(&detail, "ci_cached"), 0, "{detail}");
    assert_eq!(batches, repository_ci_batches());
    assert_eq!(rest_ci_reads(&first), 6);
    assert_eq!(
        serde_json::to_value(read.expect("the first load reads")).unwrap(),
        repository_ci_answer()
    );

    // The next load: the repository read answers, and no CI request follows.
    let mut answers = repository_issue_answers(&fixture);
    answers.truncate(9);
    let second = queued_http_server(answers);
    read_repository_owing_ci(&second.base, &state).await;
    let capture = ThreadLogCapture::start();
    let (read, batches) = repository_ci_with(
        &client(),
        &second.base,
        &state,
        Some(&path),
        &no_limit_wait,
        1,
    )
    .await;
    let detail = repository_ci_detail(&read);
    let lines = github_read_lines(&capture);
    assert_eq!(lines.len(), 1, "one line for the one read: {lines:?}");
    assert_eq!(read_count(&lines[0], "ci_requests"), 0, "{}", lines[0]);
    assert_eq!(read_count(&detail, "ci_cached"), 2, "{detail}");
    assert_eq!(second.raw_requests().len(), 9);
    assert_eq!(
        batches,
        repository_ci_batches(),
        "a saved verdict arrives as a read one does"
    );
    assert_eq!(
        serde_json::to_value(read.expect("the second load answers")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(
        read_row(&path, "ci"),
        ci_cache_body(
            LOGIN,
            &[],
            with_entry(repository_ci_entries(), "PR_other", other_entry())
        ),
        "another repository's verdict survives"
    );
}

#[tokio::test]
async fn a_repository_load_stopped_partway_continues_from_what_it_saved() {
    let fixture = repository_fixture();
    let tmp = TempDir::new("ci-cache-repository-stopped");
    let path = ci_cache_in(&tmp);
    let answers = repository_issue_answers(&fixture);
    let state = connected_session();
    let first = queued_http_server(answers.clone());
    read_repository_owing_ci(&first.base, &state).await;
    let stopped = repository_ci_fetch_impl(
        &client(),
        &first.base,
        &state,
        Some(&path),
        &|_| {
            cancel_project_pull(&state);
        },
        LimitClock::real(&no_limit_wait),
        1,
    )
    .await;
    assert_eq!(stopped.err(), Some(GithubFailure::Cancelled));
    assert_eq!(
        read_row(&path, "ci"),
        ci_cache_body(LOGIN, &[], json!({ "PR_502": pr502_entry() })),
        "the verdict read before the stop is kept, and the one after it is not read"
    );

    // The next load answers #502 from the cache and reads #501 alone.
    let mut rest = answers[..9].to_vec();
    rest.extend_from_slice(&answers[12..15]);
    let second = queued_http_server(rest);
    read_repository_owing_ci(&second.base, &state).await;
    let (read, batches) = repository_ci_with(
        &client(),
        &second.base,
        &state,
        Some(&path),
        &no_limit_wait,
        1,
    )
    .await;
    let detail = repository_ci_detail(&read);
    assert_eq!(read_count(&detail, "ci_cached"), 1, "{detail}");
    assert_eq!(rest_ci_reads(&second), 3);
    assert_eq!(batches, repository_ci_batches());
    assert_eq!(
        serde_json::to_value(read.expect("the next load answers")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(
        read_row(&path, "ci"),
        ci_cache_body(LOGIN, &[], repository_ci_entries())
    );

    // A Disconnect during the read deletes what it saved, and nothing after it writes again.
    let disconnected_folder = tmp.0.join("disconnected");
    let disconnected = disconnected_folder.join("desktop.sqlite3");
    let state = connected_session();
    let server = queued_http_server(answers);
    read_repository_owing_ci(&server.base, &state).await;
    let read = repository_ci_fetch_impl(
        &client(),
        &server.base,
        &state,
        Some(&disconnected),
        &|_| {
            disconnect_impl(&state, Some(&disconnected_folder));
        },
        LimitClock::real(&no_limit_wait),
        1,
    )
    .await;
    assert!(read.is_err(), "a disconnected load hands the page nothing");
    assert!(
        cache_row(&disconnected, "ci").is_none(),
        "Disconnect cleared the row and nothing wrote it again"
    );
}

// The combined budget's reserve is spent before the CI read starts, with the fixture's two
// members reading one installation that withholds the Actions read. `saved` is the payload the
// read finds.
async fn budget_stopped_repository_ci(
    path: &Path,
    saved: Value,
) -> (
    Result<GithubRepositoryCiRead, GithubFailure>,
    Vec<Value>,
    usize,
) {
    write_row(path, "ci", &ci_cache_body(LOGIN, &["octo-team"], saved));
    let (mut answers, first_ci) = ci_order_answers();
    answers[first_ci - 1] =
        answers[first_ci - 1].replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
    let server = queued_http_server(answers);
    let state = connected_session();
    repositories_read_and_merged(
        &client(),
        &server.base,
        &state,
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let (read, batches) = repository_ci_with(
        &client(),
        &server.base,
        &state,
        Some(path),
        &no_limit_wait,
        1,
    )
    .await;
    (read, batches, server.raw_requests().len() - first_ci)
}

#[tokio::test]
async fn a_saved_verdict_stands_and_names_no_limit_after_the_combined_budget_stopped() {
    let tmp = TempDir::new("ci-cache-repository-budget");
    let path = ci_cache_in(&tmp);
    let entry = |merged_at: &str| {
        json!({
            "merged_at": merged_at,
            "ci": { "kind": "counted", "failed_heads": 0, "green": true }
        })
    };
    let saved = |id: &str| json!({"id":id,"ci":counted(0, true)});

    // One saved: it is first, and the four after it settle with the budget's reset.
    let (read, batches, requests) =
        budget_stopped_repository_ci(&path, json!({ "PR_A503": entry("2026-08-12T12:00:00Z") }))
            .await;
    let detail = repository_ci_detail(&read);
    let answer = serde_json::to_value(read.expect("the load answers")).unwrap();
    assert_eq!(requests, 0, "no request is sent");
    assert_eq!(read_count(&detail, "ci_cached"), 1, "{detail}");
    assert_eq!(batches, [json!([saved("PR_A503")])]);
    let mut updates = vec![saved("PR_A503")];
    updates.extend(
        ["PR_B503", "PR_A502", "PR_B504", "PR_A501"]
            .map(|id| json!({"id":id,"ci":budget_exhausted(RESET)})),
    );
    assert_eq!(answer["updates"], json!(updates));

    // All five saved: nothing was left unread, so no limit and no reset.
    let (read, batches, requests) = budget_stopped_repository_ci(
        &path,
        json!({
            "PR_A503": entry("2026-08-12T12:00:00Z"),
            "PR_B503": entry("2026-08-12T12:00:00Z"),
            "PR_A502": entry("2026-08-12T12:00:00Z"),
            "PR_B504": entry("2026-08-11T12:00:00Z"),
            "PR_A501": entry("2026-08-10T12:00:00Z"),
        }),
    )
    .await;
    let ids = ["PR_A503", "PR_B503", "PR_A502", "PR_B504", "PR_A501"];
    let answer = serde_json::to_value(read.expect("the load answers")).unwrap();
    assert_eq!(requests, 0, "no request is sent");
    assert_eq!(batches, ids.map(|id| json!([saved(id)])));
    assert_eq!(answer["updates"], json!(ids.map(saved)));
    assert_eq!(answer["qualityLimits"], json!([]));
    assert_eq!(
        answer["repositories"],
        json!([
            {"repositoryId":"R_A","ciBudgetReset":null},
            {"repositoryId":"R_B","ciBudgetReset":null}
        ])
    );
}

#[tokio::test]
async fn a_repository_load_notes_a_corrupt_or_unwritable_file_and_still_answers() {
    let fixture = repository_fixture();
    let tmp = TempDir::new("ci-cache-repository-file");
    let path = ci_cache_in(&tmp);
    seed_cache_rows(&path, &[("ci", b"{ not the cache")]);
    let state = connected_session();
    let server = queued_http_server(repository_issue_answers(&fixture));
    read_repository_owing_ci(&server.base, &state).await;
    let (read, _) = repository_ci_with(
        &client(),
        &server.base,
        &state,
        Some(&path),
        &no_limit_wait,
        1,
    )
    .await;
    let detail = repository_ci_detail(&read);
    assert_eq!(
        serde_json::to_value(read.expect("a corrupt payload still answers")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(rest_ci_reads(&server), 6, "the payload is ignored whole");
    assert_eq!(read_count(&detail, "ci_cached"), 0, "{detail}");
    assert_eq!(read_field(&detail, "ci_cache"), "corrupt", "{detail}");
    assert_eq!(
        read_row(&path, "ci"),
        ci_cache_body(LOGIN, &[], repository_ci_entries()),
        "and replaced by the verdicts read"
    );

    // A data folder that is a file cannot hold the cache, and nor can no folder at all.
    let blocker = tmp.0.join("blocker");
    std::fs::write(&blocker, b"").unwrap();
    let blocked = blocker.join("desktop.sqlite3");
    for ci_cache in [Some(blocked.as_path()), None] {
        let server = queued_http_server(repository_issue_answers(&fixture));
        let state = connected_session();
        read_repository_owing_ci(&server.base, &state).await;
        let (read, batches) =
            repository_ci_with(&client(), &server.base, &state, ci_cache, &no_limit_wait, 1).await;
        let detail = repository_ci_detail(&read);
        assert_eq!(batches, repository_ci_batches());
        assert_eq!(
            serde_json::to_value(read.expect("an unwritable file still answers")).unwrap(),
            repository_ci_answer()
        );
        assert!(detail.contains("ci_cache=unwritable"), "{detail}");
        assert_eq!(
            detail.contains("ci_cache=unreadable"),
            ci_cache.is_some(),
            "{detail}"
        );
    }
}

#[tokio::test]
async fn repository_ci_read_refuses_with_nothing_pending_without_taking_the_floor() {
    let nothing_pending = Some(GithubFailure::NothingPending);

    let server = queued_http_server(vec![]);
    let state = connected_session();
    let generation = state.pull_generation.load(Ordering::SeqCst);
    let refused = repository_ci_fetch_impl(
        &client(),
        &server.base,
        &state,
        None,
        &|_| {},
        LimitClock::real(&no_limit_wait),
        1,
    )
    .await;
    assert_eq!(refused.err(), nothing_pending);
    assert_eq!(state.pull_generation.load(Ordering::SeqCst), generation);
    assert!(server.raw_requests().is_empty());

    // The slot is taken once, and a sign-in since the read leaves nothing owed under it.
    for second_read in [true, false] {
        let (answers, first_ci) = ci_order_answers();
        let server = queued_http_server(answers);
        let state = connected_session();
        repositories_read_and_merged(
            &client(),
            &server.base,
            &state,
            &shared_installation_refs(),
            &|_| {},
        )
        .await
        .unwrap();
        if second_read {
            assert!(repository_ci_fetch_impl(
                &client(),
                &server.base,
                &state,
                None,
                &|_| {},
                LimitClock::real(&no_limit_wait),
                1
            )
            .await
            .is_ok());
        } else {
            let mut cell = lock_field(&state.cell);
            let epoch = cell.epoch;
            commit_if_current(
                &mut cell,
                epoch,
                Session {
                    token: "different-credential".into(),
                    login: LOGIN.into(),
                    user_id: None,
                    expires_at: SystemTime::now() + Duration::from_secs(3600),
                    refresh: String::new(),
                },
            )
            .unwrap();
        }
        let generation = state.pull_generation.load(Ordering::SeqCst);
        let sent = server.raw_requests().len();
        let refused = repository_ci_fetch_impl(
            &client(),
            &server.base,
            &state,
            None,
            &|_| {},
            LimitClock::real(&no_limit_wait),
            1,
        )
        .await;
        assert_eq!(refused.err(), nothing_pending);
        assert_eq!(state.pull_generation.load(Ordering::SeqCst), generation);
        assert_eq!(server.raw_requests().len(), sent);
        assert_eq!(sent, if second_read { first_ci + 15 } else { first_ci });
    }
}

#[tokio::test]
async fn a_disconnect_forgets_the_repository_ci_read() {
    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    repository_read_and_merged(
        &client(),
        &server.base,
        &state,
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    assert!(lock_field(&state.repository_ci_pending).is_some());
    disconnect_impl(&state, None);
    assert!(lock_field(&state.repository_ci_pending).is_none());
    lock_field(&state.cell).current = lock_field(&connected_session().cell).current.take();
    let refused = repository_ci_fetch_impl(
        &client(),
        &server.base,
        &state,
        None,
        &|_| {},
        LimitClock::real(&no_limit_wait),
        1,
    )
    .await;
    assert_eq!(refused.err(), Some(GithubFailure::NothingPending));
    assert_eq!(server.raw_requests().len(), 9);
}

// The merged pull request summary query, the detail batch query, and any REST pull request
// path, the reviews endpoint included.
fn merged_read_requests(server: &HeldServer) -> Vec<String> {
    server
        .raw_requests()
        .into_iter()
        .filter(|request| {
            let line = request_line(request);
            request.contains("states:[MERGED]")
                || request.contains("nodes(ids:$ids)")
                || line.contains("/pulls/")
                || line.contains("/reviews")
        })
        .collect()
}

#[tokio::test]
async fn repository_staged_stage_one_sends_no_merged_pull_request_request() {
    // By hand: two repository pages of the installation, two issue pages, one label page,
    // then the permission list.
    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    let read = repository_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    let lines = request_lines(&server);
    assert_eq!(lines.len(), 6, "{lines:?}");
    assert_eq!(lines[5], installations_line());
    assert!(merged_read_requests(&server).is_empty());
    assert_eq!(dto["mergedPullRequests"], json!({"kind":"notread"}));
    assert!(dto["ciBudgetReset"].is_null());

    // By hand: the rate preflight, the shared installation's repositories, each member's
    // issues, then the permission list.
    let (answers, _) = ci_order_answers();
    let server = queued_http_server(answers);
    let read = repositories_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let mut dto = serde_json::to_value(read).unwrap();
    assert_eq!(server.raw_requests().len(), 5);
    assert!(merged_read_requests(&server).is_empty());
    let reads = read_members(&mut dto);
    assert_eq!(reads.len(), 2);
    for member in reads {
        assert_eq!(member["mergedPullRequests"], json!({"kind":"notread"}));
        assert!(member["ciBudgetReset"].is_null());
    }
}

#[tokio::test]
async fn repository_staged_merged_read_is_taken_once_and_refused_after_disconnect_or_sign_in() {
    for after in ["merged read", "disconnect", "sign-in"] {
        let server = queued_http_server(repository_issue_answers(&repository_fixture()));
        let state = connected_session();
        repository_fetch_impl(
            &client(),
            &server.base,
            &state,
            101,
            "R_REPOSITORY",
            &|_| {},
        )
        .await
        .unwrap();
        assert!(
            lock_field(&state.repository_merged_pending).is_some(),
            "{after}"
        );
        match after {
            "merged read" => {
                let read = repository_merged_fetch_impl(&client(), &server.base, &state).await;
                assert!(read.is_ok(), "{:?}", read.as_ref().err());
            }
            "disconnect" => {
                disconnect_impl(&state, None);
                assert!(lock_field(&state.repository_merged_pending).is_none());
                lock_field(&state.cell).current =
                    lock_field(&connected_session().cell).current.take();
            }
            _ => {
                let mut cell = lock_field(&state.cell);
                let epoch = cell.epoch;
                commit_if_current(
                    &mut cell,
                    epoch,
                    Session {
                        token: "different-credential".into(),
                        login: LOGIN.into(),
                        user_id: None,
                        expires_at: SystemTime::now() + Duration::from_secs(3600),
                        refresh: String::new(),
                    },
                )
                .unwrap();
            }
        }
        let generation = state.pull_generation.load(Ordering::SeqCst);
        let sent = server.raw_requests().len();
        let refused = repository_merged_fetch_impl(&client(), &server.base, &state).await;
        assert_eq!(
            refused.err(),
            Some(GithubFailure::NothingPending),
            "{after}"
        );
        assert_eq!(
            state.pull_generation.load(Ordering::SeqCst),
            generation,
            "{after}"
        );
        assert_eq!(server.raw_requests().len(), sent, "{after}");
        // By hand: stage one's six requests, then the merged read's two summary pages and its
        // one detail batch.
        assert_eq!(sent, if after == "merged read" { 9 } else { 6 }, "{after}");
    }
}

#[tokio::test]
async fn repository_staged_merged_read_continues_the_combined_budget() {
    // Stage one of ci_order_answers, by hand: the rate preflight, the shared installation's
    // repositories, each member's issues and the permission list, five requests.
    let (mut reserve, _) = ci_order_answers();
    // The permission answer leaves 49 core requests, below the reserve of 50, so the merged
    // stage sends nothing.
    reserve[4] = reserve[4].replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
    reserve.truncate(5);
    // 93 padding pages ahead of the installation's page make stage one 98 requests: the
    // preflight, 94 repository pages, two issue reads and the permission list. The two
    // summaries are requests 99 and 100, and the cap refuses the detail batch.
    let (mut cap, _) = ci_order_answers();
    let mut inventory: Vec<String> = (0..93)
        .map(|page| {
            more(&json!({"total_count":95,"repositories":[{
                "node_id":format!("R_PAD_{page}"),"full_name":format!("octo-team/pad-{page}"),
                "private":false,"archived":false,"has_issues":false
            }]}))
        })
        .collect();
    inventory.push(ok(&json!({"total_count":95,"repositories":[
        {"node_id":"R_A","full_name":"octo-team/a","private":false,"archived":false,"has_issues":true},
        {"node_id":"R_B","full_name":"octo-team/b","private":false,"archived":false,"has_issues":true}
    ]})));
    cap.splice(1..2, with_aggregate_budget(inventory));
    cap.truncate(100);
    // What the single combined read answers for the same two stops.
    let unread = json!({"kind":"unavailable","reason":"budget"});
    let none_read =
        json!({"kind":"read","readCount":0,"totalCount":0,"unlinkedCount":0,"capped":false});
    for (answers, stage_one, merged, reset, reason, stages, ci) in [
        (
            reserve,
            5,
            unread,
            json!(RESET),
            "reserve",
            json!(["merged-pulls", "pull-details", "ci"]),
            budget_exhausted(RESET),
        ),
        (
            cap,
            98,
            none_read,
            Value::Null,
            "request-cap",
            json!(["pull-details", "ci"]),
            ci_kind("capped"),
        ),
    ] {
        let server = queued_http_server(answers);
        let state = connected_session();
        repositories_fetch_impl(
            &client(),
            &server.base,
            &state,
            &shared_installation_refs(),
            &|_| {},
        )
        .await
        .unwrap();
        assert_eq!(server.raw_requests().len(), stage_one, "{reason}");
        let answer = serde_json::to_value(
            repository_merged_fetch_impl(&client(), &server.base, &state)
                .await
                .expect("the merged stage answers"),
        )
        .unwrap();
        assert_eq!(
            server.raw_requests().len(),
            if reason == "reserve" { 5 } else { 100 },
            "{reason}"
        );
        assert_eq!(
            answer["repositories"],
            json!(["R_A", "R_B"].map(|id| json!({
                "repositoryId":id,"mergedPullRequests":merged,"ciBudgetReset":reset
            }))),
            "{reason}"
        );
        assert_eq!(
            answer["qualityLimits"],
            json!(["R_A", "R_B"].map(|id| json!({
                "repositoryId":id,"reason":reason,"stages":stages,
                "reset":reset,"retryAfterSeconds":null
            }))),
            "{reason}"
        );
        let mut updates = answer["updates"].as_array().unwrap().clone();
        updates.sort_by_key(|update| update["id"].as_str().unwrap().to_string());
        assert_eq!(
            updates,
            ["PR_A501", "PR_A502", "PR_A503", "PR_B503", "PR_B504"]
                .map(|id| json!({"id":id,"reverts":null,"revertsCapped":false,"ci":ci})),
            "{reason}"
        );
    }
}

#[tokio::test]
async fn repository_read_refuses_partial_or_malformed_connections() {
    let fixture = repository_fixture();
    let server = queued_http_server(repository_issue_answers(&fixture));
    let seen = Mutex::new(Vec::new());
    let read = repository_read_and_ci(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|p| {
            lock_field(&seen).push((p.phase, p.loaded, p.total));
        },
        &no_limit_wait,
    )
    .await
    .expect("every authored issue and continued label must be readable");
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(dto["issues"].as_array().unwrap().len(), 13);
    assert_eq!(
        dto["issues"][0]["labels"],
        json!(["blocked", "\"><svg onload=sentinel>"])
    );
    assert_eq!(
        dto["issues"][0]["title"],
        json!("<img src=x onerror=sentinel> & filed")
    );
    let issues = dto["issues"].as_array().unwrap();
    let open = issues.iter().find(|i| i["number"] == 67).unwrap();
    let closed = issues.iter().find(|i| i["number"] == 68).unwrap();
    assert_eq!(open["state"], "OPEN");
    assert!(open["stateReason"].is_null() && open["closedAt"].is_null());
    assert_eq!(closed["state"], "CLOSED");
    assert!(closed["stateReason"].is_null());
    assert_eq!(closed["closedAt"], "2026-08-20T12:00:00Z");
    assert_eq!(closed["subIssueCount"], 0);
    assert_eq!(closed["issueType"], "Story");
    let keys: std::collections::BTreeSet<_> = closed
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        std::collections::BTreeSet::from([
            "id",
            "number",
            "title",
            "createdAt",
            "updatedAt",
            "closedAt",
            "state",
            "stateReason",
            "repositoryId",
            "repository",
            "issueType",
            "subIssueCount",
            "labels",
            "closingPrs"
        ])
    );
    assert!(!dto.to_string().contains("SENTINEL-BODY") && !dto.to_string().contains(TOKEN));
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 15);
    // The issue reads, then after the permission list the merged read's summaries and batch.
    for request in raw[2..5].iter().chain(&raw[6..9]) {
        assert!(request.starts_with("POST /graphql HTTP/1.1"));
    }
    let continuation: Value = serde_json::from_str(&request_body(&raw[3])).unwrap();
    assert_eq!(
        continuation["variables"],
        json!({"repositoryId":"R_REPOSITORY","cursor":"issues-next"})
    );
    let labels: Value = serde_json::from_str(&request_body(&raw[4])).unwrap();
    assert_eq!(
        labels["variables"],
        json!({"id":"I_REPOSITORY_1","cursor":"labels-next"})
    );
    assert!(lock_field(&seen).contains(&("issues", 13, 13)));
    for case in [
        "duplicate-id",
        "duplicate-number",
        "number-zero",
        "number-unsafe",
        "title",
        "created-date",
        "updated-date",
        "closed-null",
        "closed-before-created",
        "open-closure",
        "state",
        "reason-unknown",
        "reason-missing",
        "reason-type",
        "type",
        "subissues-negative",
        "subissues-fractional",
        "repository-id",
        "repository-name",
        "labels-duplicate",
        "label-name",
        "labels-short",
        "labels-total",
        "labels-cursor",
        "issues-short",
        "issues-total",
        "issues-cursor",
        "outer-null",
        "outer-id-type",
        "outer-name-missing",
        "provider",
        "permission",
        "rate",
        "redirect",
    ] {
        let mut changed = fixture.clone();
        let node = &mut changed["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"][0];
        match case {
            "number-zero" => node["number"] = json!(0),
            "number-unsafe" => node["number"] = json!(JS_SAFE_INTEGER + 1),
            "title" => node["title"] = Value::Null,
            "created-date" => node["createdAt"] = json!("2026-02-30T12:00:00Z"),
            "updated-date" => node["updatedAt"] = json!("not-a-finite-instant"),
            "closed-null" => node["closedAt"] = Value::Null,
            "closed-before-created" => node["closedAt"] = json!("2026-01-01T12:00:00Z"),
            "open-closure" => node["state"] = json!("OPEN"),
            "state" => node["state"] = json!("FUTURE_STATE"),
            "reason-unknown" => node["stateReason"] = json!("FUTURE_REASON"),
            "reason-missing" => {
                node.as_object_mut().unwrap().remove("stateReason");
            }
            "reason-type" => node["stateReason"] = json!(7),
            "type" => node["issueType"] = json!({"name":4}),
            "subissues-negative" => node["subIssuesSummary"]["total"] = json!(-1),
            "subissues-fractional" => node["subIssuesSummary"]["total"] = json!(1.5),
            "repository-id" => node["repository"]["id"] = json!("R_OTHER"),
            "repository-name" => node["repository"]["nameWithOwner"] = json!("octo-team/other"),
            _ => {}
        }
        match case {
            "duplicate-id" => {
                changed["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"][1]["id"] =
                    json!("I_REPOSITORY_1")
            }
            "duplicate-number" => {
                changed["graphql"]["issues1"]["data"]["node"]["issues"]["nodes"][1]["number"] =
                    json!(1)
            }
            "labels-duplicate" => {
                changed["graphql"]["labels2"]["data"]["node"]["labels"]["nodes"][0]["id"] =
                    json!("L_BLOCKED")
            }
            "label-name" => {
                changed["graphql"]["labels2"]["data"]["node"]["labels"]["nodes"][0]["name"] =
                    Value::Null
            }
            "labels-short" => {
                changed["graphql"]["labels2"]["data"]["node"]["labels"]["nodes"] = json!([])
            }
            "labels-total" => {
                changed["graphql"]["labels2"]["data"]["node"]["labels"]["totalCount"] = json!(3)
            }
            "labels-cursor" => {
                changed["graphql"]["labels2"]["data"]["node"]["labels"]["pageInfo"] =
                    json!({"hasNextPage":true,"endCursor":"labels-next"})
            }
            "issues-short" => {
                changed["graphql"]["issues2"]["data"]["node"]["issues"]["nodes"] = json!([])
            }
            "issues-total" => {
                changed["graphql"]["issues2"]["data"]["node"]["issues"]["totalCount"] = json!(14)
            }
            "issues-cursor" => {
                changed["graphql"]["issues2"]["data"]["node"]["issues"]["pageInfo"] =
                    json!({"hasNextPage":true,"endCursor":"issues-next"})
            }
            "outer-null" => changed["graphql"]["issues2"]["data"]["node"] = Value::Null,
            "outer-id-type" => changed["graphql"]["issues2"]["data"]["node"]["id"] = json!(101),
            "outer-name-missing" => {
                changed["graphql"]["issues2"]["data"]["node"]
                    .as_object_mut()
                    .unwrap()
                    .remove("nameWithOwner");
            }
            "provider" => {
                changed["graphql"]["issues1"]["errors"] =
                    json!([{"type":"SERVICE_UNAVAILABLE","message":"SENTINEL-BODY"}])
            }
            _ => {}
        }
        let mut answers = repository_issue_answers(&changed);
        match case {
            "permission" => answers[2] = json_response(403, &json!({})),
            "rate" => {
                answers[2] = json_response_with_header(403, "X-RateLimit-Remaining: 0", &json!({}))
            }
            "redirect" => {
                answers[2] = json_response_with_header(
                    302,
                    "Location: https://evil.invalid/steal",
                    &json!({}),
                )
            }
            _ => {}
        }
        let server = queued_http_server(answers);
        let refused = repository_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            101,
            "R_REPOSITORY",
            &|_| {},
        )
        .await;
        assert!(refused.is_err(), "must refuse {case}");
        assert!(!refused.unwrap_err().to_string().contains("SENTINEL-BODY"));
    }
    for mismatch in [None, Some("id"), Some("nameWithOwner")] {
        let mut first = fixture["graphql"]["issues1"].clone();
        let mut nodes = first["data"]["node"]["issues"]["nodes"].as_array().unwrap()[1..3].to_vec();
        for node in &mut nodes {
            node["labels"] = json!({"totalCount":0,"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]});
            node["closedByPullRequestsReferences"] = json!({"totalCount":0,"nodes":[]});
        }
        first["data"]["node"]["issues"] = json!({"totalCount":2,"pageInfo":{"hasNextPage":true,"endCursor":"empty-next"},"nodes":nodes});
        let mut last = fixture["graphql"]["issues2"].clone();
        last["data"]["node"]["issues"] =
            json!({"totalCount":2,"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]});
        if let Some(field) = mismatch {
            last["data"]["node"][field] = json!("wrong");
        }
        let mut answers = selected_repository_answers(&fixture);
        answers.extend([json_response(200, &first), json_response(200, &last)]);
        if mismatch.is_none() {
            answers.push(json_response(
                200,
                &installations_body(&[("octo-team", every_grant())]),
            ));
            for key in ["merged1", "merged2"] {
                answers.push(json_response(200, &fixture["graphql"][key]));
            }
        }
        let server = queued_http_server(answers);
        let result = repository_read_and_merged(
            &client(),
            &server.base,
            &connected_session(),
            101,
            "R_REPOSITORY",
            &|_| {},
        )
        .await;
        if mismatch.is_none() {
            assert_eq!(result.unwrap()["issues"].as_array().unwrap().len(), 2);
        } else {
            assert_eq!(result.unwrap_err(), GithubFailure::InconsistentInventory);
        }
        let raw = server.raw_requests();
        assert_eq!(raw.len(), if mismatch.is_none() { 7 } else { 4 });
        assert!(raw[2..4]
            .iter()
            .all(|r| r.starts_with("POST /graphql HTTP/1.1")));
    }
    let server = queued_http_server(vec![]);
    let state = connected_session();
    let client = client();
    let report = |_: GithubProjectProgress| {};
    let ctx = begin_pull(&client, &server.base, &state, &report)
        .await
        .unwrap();
    let read = ConnectionRead {
        query: REPOSITORY_ISSUES_QUERY,
        path: &["node", "issues"],
        phase: Some("issues"),
        identity: node_id,
        expected_repository: Some(RepositoryConnectionIdentity {
            id: "R_REPOSITORY".into(),
            name_with_owner: "octo-team/flow".into(),
        }),
    };
    assert_eq!(
        collect_connection(
            &ctx,
            &read,
            &json!({"repositoryId":"R_REPOSITORY"}),
            Some(&fixture["graphql"]["issues1"]["data"]["node"]["issues"])
        )
        .await
        .unwrap_err(),
        GithubFailure::BadPage
    );
    assert!(server.raw_requests().is_empty());
}

#[tokio::test]
async fn repository_read_cannot_return_after_cancel_or_credential_change() {
    let fixture = repository_fixture();
    let server = serve_in_order(repository_issue_answers(&fixture), Some(4));
    let state = connected_session();
    let native_client = client();
    let report = |_: GithubProjectProgress| {};
    let mut pull = Box::pin(repository_read_and_ci(
        &native_client,
        &server.base,
        &state,
        101,
        "R_REPOSITORY",
        &report,
        &no_limit_wait,
    ));
    tokio::select! {
        outcome=&mut pull => panic!("healthy read must reach held response, not refuse early: {:?}",outcome.err()),
        _=server.wait_received()=> {}
    }
    server.release();
    let read = pull
        .await
        .expect("healthy held-response control must return the full inventory");
    assert_eq!(read["issues"].as_array().unwrap().len(), 13);
    assert_eq!(server.raw_requests().len(), 15);
    // Request 4 is the repository read's, request 9 the CI read's first.
    for (held, action) in [4, 9]
        .into_iter()
        .flat_map(|held| ["cancel", "supersede", "credential"].map(|action| (held, action)))
    {
        let server = serve_in_order(repository_issue_answers(&fixture), Some(held));
        let state = connected_session();
        let native_client = client();
        let report = |_: GithubProjectProgress| {};
        let mut pull = Box::pin(repository_read_and_ci(
            &native_client,
            &server.base,
            &state,
            101,
            "R_REPOSITORY",
            &report,
            &no_limit_wait,
        ));
        tokio::select! {
            outcome=&mut pull=>panic!("must reach held response for {action}: {:?}",outcome.err()),
            _=server.wait_received()=>{}
        }
        match action {
            "cancel" => cancel_project_pull(&state),
            "supersede" => {
                start_project_pull(&state);
            }
            "credential" => {
                let mut cell = lock_field(&state.cell);
                let epoch = cell.epoch;
                commit_if_current(
                    &mut cell,
                    epoch,
                    Session {
                        token: "different-credential".into(),
                        login: LOGIN.into(),
                        user_id: None,
                        expires_at: SystemTime::now() + Duration::from_secs(3600),
                        refresh: String::new(),
                    },
                )
                .unwrap();
            }
            _ => unreachable!(),
        }
        server.release();
        assert_eq!(
            pull.await.unwrap_err(),
            if action == "cancel" {
                GithubFailure::Cancelled
            } else {
                GithubFailure::Superseded
            }
        );
        assert_eq!(server.raw_requests().len(), held + 1);
    }
    let server = queued_http_server(repository_issue_answers(&fixture));
    let state = connected_session();
    let refused =
        repository_fetch_impl(&client(), &server.base, &state, 101, "R_REPOSITORY", &|p| {
            if p.phase == "details" && p.loaded == 13 {
                cancel_project_pull(&state);
            }
        })
        .await;
    assert_eq!(
        refused.unwrap_err(),
        GithubFailure::Cancelled,
        "the final progress callback cannot authorize a stale success"
    );
    assert_eq!(server.raw_requests().len(), 5);
}

#[tokio::test]
async fn repository_inventory_is_complete_and_installation_scoped() {
    let fixture = repository_fixture();
    let server = queued_http_server(repository_inventory_answers(&fixture));
    let seen = Mutex::new(Vec::new());
    let read = repositories_impl(&client(), &server.base, &connected_session(), &|p| {
        lock_field(&seen).push((p.phase, p.loaded, p.total));
    })
    .await
    .expect("a granted multi-page inventory must succeed");
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(dto.as_array().unwrap().len(), 3);
    assert_eq!(dto[0], fixture["repository"]);
    assert_eq!(dto[2]["installationId"], 202);
    let raw = server.raw_requests();
    let paths: Vec<_> = raw.iter().map(|r| r.lines().next().unwrap()).collect();
    assert_eq!(
        paths,
        [
            "GET /user/installations?per_page=100&page=1 HTTP/1.1",
            "GET /user/installations?per_page=100&page=2 HTTP/1.1",
            "GET /user/installations/101/repositories?per_page=100&page=1 HTTP/1.1",
            "GET /user/installations/101/repositories?per_page=100&page=2 HTTP/1.1",
            "GET /user/installations/202/repositories?per_page=100&page=1 HTTP/1.1",
        ]
    );
    assert!(raw
        .iter()
        .all(|r| !r.contains("evil.invalid") && r.contains(&format!("Bearer {TOKEN}"))));
    assert!(lock_field(&seen).contains(&("repositories", 2, 2)));
    assert!(!dto.to_string().contains("SENTINEL"));
    for case in [
        "short",
        "duplicate",
        "changed",
        "malformed",
        "empty",
        "unsafe-id",
        "hostile-name",
        "repo-short",
        "repo-duplicate",
        "repo-changed",
        "negative-total",
        "fractional-total",
        "bad-boolean",
        "permission",
        "rate",
        "redirect",
    ] {
        let mut answers = repository_inventory_answers(&fixture);
        match case {
            "short" => answers[0] = json_response(200, &fixture["installationPages"][0]),
            "duplicate" => answers[1] = json_response(200, &fixture["installationPages"][0]),
            "changed" => {
                let mut body = fixture["installationPages"][1].clone();
                body["total_count"] = json!(3);
                answers[1] = json_response(200, &body);
            }
            "malformed" => {
                answers[2] = json_response(200, &json!({"total_count": 2, "repositories": null}))
            }
            "empty" => {
                answers[0] = json_response_with_header(
                    200,
                    "Link: <https://evil.invalid>; rel=\"next\"",
                    &json!({"total_count":2,"installations":[]}),
                )
            }
            "unsafe-id" => {
                let mut body = fixture["installationPages"][0].clone();
                body["installations"][0]["id"] = json!(JS_SAFE_INTEGER + 1);
                answers[0] = json_response(200, &body);
            }
            "hostile-name" => {
                let mut body = fixture["repositoryPages"]["101"][0].clone();
                body["repositories"][0]["full_name"] = json!("octo-team/../../steal");
                answers[2] = json_response(200, &body);
            }
            "repo-short" => answers[2] = json_response(200, &fixture["repositoryPages"]["101"][0]),
            "repo-duplicate" => {
                answers[3] = json_response(200, &fixture["repositoryPages"]["101"][0])
            }
            "repo-changed" => {
                let mut body = fixture["repositoryPages"]["101"][1].clone();
                body["total_count"] = json!(3);
                answers[3] = json_response(200, &body);
            }
            "negative-total" | "fractional-total" => {
                let mut body = fixture["installationPages"][0].clone();
                body["total_count"] = if case == "negative-total" {
                    json!(-1)
                } else {
                    json!(1.5)
                };
                answers[0] = json_response(200, &body);
            }
            "bad-boolean" => {
                let mut body = fixture["repositoryPages"]["101"][0].clone();
                body["repositories"][0]["has_issues"] = json!("true");
                answers[2] = json_response(200, &body);
            }
            "permission" => answers[0] = json_response(403, &json!({})),
            "rate" => {
                answers[0] = json_response_with_header(403, "X-RateLimit-Remaining: 0", &json!({}))
            }
            "redirect" => {
                answers[0] = json_response_with_header(
                    302,
                    "Location: https://evil.invalid/steal",
                    &json!({}),
                )
            }
            _ => unreachable!(),
        }
        let server = queued_http_server(answers);
        assert!(
            repositories_impl(&client(), &server.base, &connected_session(), &|_| {})
                .await
                .is_err(),
            "{case}"
        );
        assert!(server
            .raw_requests()
            .iter()
            .all(|r| !r.contains("evil.invalid")));
    }
    for cap in [INSTALLATIONS_PAGE_CAP, REPOSITORIES_PAGE_CAP] {
        let mut answers = Vec::new();
        if cap == REPOSITORIES_PAGE_CAP {
            answers.push(json_response(
                200,
                &json!({"total_count":1,"installations":[{"id":101}]}),
            ));
        }
        for page in 1..=cap {
            let body = if cap == INSTALLATIONS_PAGE_CAP {
                json!({"total_count":cap+1,"installations":[{"id":page}]})
            } else {
                let mut repo = fixture["repositoryPages"]["101"][0]["repositories"][0].clone();
                repo["node_id"] = json!(format!("R_{page}"));
                json!({"total_count":cap+1,"repositories":[repo]})
            };
            answers.push(json_response_with_header(
                200,
                "Link: <https://evil.invalid>; rel=\"next\"",
                &body,
            ));
        }
        let server = queued_http_server(answers);
        assert_eq!(
            repositories_impl(&client(), &server.base, &connected_session(), &|_| {})
                .await
                .unwrap_err(),
            GithubFailure::RepositoryInventoryIncomplete
        );
        assert_eq!(
            server.raw_requests().len(),
            cap as usize + usize::from(cap == REPOSITORIES_PAGE_CAP)
        );
    }
}

#[tokio::test]
async fn a_repository_read_counts_its_ci_requests_apart() {
    let capture = ThreadLogCapture::start();
    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    repository_read_and_merged(
        &client(),
        &server.base,
        &connected_session(),
        101,
        "R_REPOSITORY",
        &|_| {},
    )
    .await
    .expect("the repository loads");
    let lines = github_read_lines(&capture);
    assert_eq!(lines.len(), 2, "one line for each stage's read: {lines:?}");
    // By hand: stage one's six requests, then the merged read's two summary pages and one
    // detail batch, the load's nine.
    for (line, op, requests) in [
        (&lines[0], "repository_fetch", 6),
        (&lines[1], "repository_merged_fetch", 3),
    ] {
        assert_eq!(read_field(line, "op"), op);
        assert_eq!(read_count(line, "requests"), requests, "{line}");
        assert_eq!(
            read_count(line, "ci_requests"),
            0,
            "the read leaves CI to the next command: {line}"
        );
    }
}

#[tokio::test]
async fn a_repository_ci_read_logs_its_requests() {
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(repository_ci_routes());
    let capture = ThreadLogCapture::start();
    assert!(repository_ci_fetch_impl(
        &client(),
        &ci.base,
        &state,
        None,
        &|_| {},
        LimitClock::real(&no_limit_wait),
        CI_LANES
    )
    .await
    .is_ok());
    let lines = github_read_lines(&capture);
    assert_eq!(lines.len(), 1, "one line for the one read: {lines:?}");
    assert_eq!(read_keys(&lines[0]), READ_LINE_KEYS);
    assert_eq!(read_field(&lines[0], "op"), "repository_ci_fetch");
    assert_eq!(read_field(&lines[0], "outcome"), "ok", "{}", lines[0]);
    // By hand: three lists for each of the fixture's two merged pull requests.
    assert_eq!(read_count(&lines[0], "requests"), 6, "{}", lines[0]);
    assert_eq!(read_count(&lines[0], "ci_requests"), 6, "{}", lines[0]);
    assert_eq!(ci_request_routes(&ci).len(), 6);
}

// Each request the CI server received, in arrival order, as its place in
// `repository_ci_routes()`: PR_502's runs, check runs and statuses are 0 to 2, PR_501's 3 to 5.
fn ci_request_routes(server: &ScriptedServer) -> Vec<usize> {
    let routes = repository_ci_routes();
    server
        .request_lines()
        .iter()
        .map(|line| {
            routes
                .iter()
                .position(|(route, _)| line.starts_with(route.as_str()))
                .unwrap_or_else(|| panic!("not a CI request of the fixture: {line}"))
        })
        .collect()
}

// The repository CI read of the fixture, its PR_502 workflow runs answering `answers` in turn;
// a limit wait is recorded in `waits` and ends at once.
async fn repository_ci_answering_runs_502(
    answers: Vec<String>,
    waits: &Mutex<Vec<Duration>>,
) -> (
    Result<GithubRepositoryCiRead, GithubFailure>,
    Vec<Value>,
    ScriptedServer,
) {
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(repository_ci_routes_answering_runs_502(answers));
    let client = client();
    let (read, batches) = repository_ci_with(
        &client,
        &ci.base,
        &state,
        None,
        &|wait| record_wait(waits, wait),
        1,
    )
    .await;
    (read, batches, ci)
}

fn secondary_limit() -> String {
    json_response_with_header(
        403,
        &format!(
            "x-ratelimit-remaining: 4000\r\nx-ratelimit-reset: {}",
            RESET_S + 7200
        ),
        &json!({ "message": "You have exceeded a secondary rate limit." }),
    )
}

fn runs_502_requests(server: &ScriptedServer) -> usize {
    server
        .request_lines()
        .iter()
        .filter(|line| line.starts_with(PR502_RUNS))
        .count()
}

#[tokio::test]
async fn a_rate_limited_repository_ci_request_waits_what_github_names_and_retries() {
    let limit = json_response_with_header(
        429,
        "retry-after: 7",
        &json!({ "message": "Too many requests" }),
    );
    let waits = Mutex::new(Vec::new());
    let capture = ThreadLogCapture::start();
    let (read, batches, ci) =
        repository_ci_answering_runs_502(vec![limit, pr502_runs_answer()], &waits).await;
    // The staging reads log their own lines; this one is the CI read's.
    let lines: Vec<String> = github_read_lines(&capture)
        .into_iter()
        .filter(|line| line.contains("op=repository_ci_fetch "))
        .collect();
    assert_eq!(lock_field(&waits).clone(), [Duration::from_secs(7)]);
    assert_eq!(
        serde_json::to_value(read.expect("the retry reads")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(batches, repository_ci_batches());
    assert_eq!(
        runs_502_requests(&ci),
        2,
        "the limited request is sent again"
    );
    assert_eq!(lines.len(), 1, "one line for the one read: {lines:?}");
    assert_eq!(read_keys(&lines[0]), READ_LINE_KEYS);
    assert_eq!(read_count(&lines[0], "requests"), 7, "{}", lines[0]);
    assert_eq!(read_count(&lines[0], "ci_requests"), 7, "{}", lines[0]);
    assert_eq!(read_count(&lines[0], "limit_waits"), 1, "{}", lines[0]);
    assert_eq!(read_count(&lines[0], "limit_wait_ms"), 7000, "{}", lines[0]);
}

#[tokio::test]
async fn a_secondary_limit_naming_no_wait_waits_a_minute_then_two() {
    let waits = Mutex::new(Vec::new());
    let (read, batches, ci) = repository_ci_answering_runs_502(
        vec![secondary_limit(), secondary_limit(), pr502_runs_answer()],
        &waits,
    )
    .await;
    assert_eq!(
        lock_field(&waits).clone(),
        [Duration::from_secs(60), Duration::from_secs(120)]
    );
    assert_eq!(
        serde_json::to_value(read.expect("the third try reads")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(batches, repository_ci_batches());
    assert_eq!(runs_502_requests(&ci), 3);
}

#[tokio::test]
async fn a_long_named_wait_is_waited_and_only_a_limit_past_the_retries_settles_as_before() {
    // However long GitHub names, the wait is taken and the request sent again.
    let long = json_response_with_header(
        429,
        "retry-after: 600",
        &json!({ "message": "Too many requests" }),
    );
    let waits = Mutex::new(Vec::new());
    let (read, batches, _) =
        repository_ci_answering_runs_502(vec![long, pr502_runs_answer()], &waits).await;
    assert_eq!(lock_field(&waits).clone(), [Duration::from_secs(600)]);
    assert_eq!(
        serde_json::to_value(read.expect("the retry reads")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(batches, repository_ci_batches());

    // Past the three retries the answer settles as a limit does without a wait.
    let spent = json_response_with_header(
        429,
        &format!("retry-after: 1\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: {RESET_S}"),
        &json!({ "message": "Too many requests" }),
    );
    let waits = Mutex::new(Vec::new());
    let (read, batches, ci) = repository_ci_answering_runs_502(vec![spent], &waits).await;
    assert_eq!(lock_field(&waits).clone(), [Duration::from_secs(1); 3]);
    assert_eq!(
        serde_json::to_value(read.expect("a spent budget answers")).unwrap(),
        json!({
            "repositories":[{"repositoryId":"R_REPOSITORY","ciBudgetReset":RESET}],
            "qualityLimits":[],
            "updates":[
                {"id":"PR_502","ci":budget_exhausted(RESET)},
                {"id":"PR_501","ci":budget_exhausted(RESET)}
            ]
        })
    );
    assert!(batches.is_empty());
    assert_eq!(
        ci.raw_requests().len(),
        4,
        "the first try and three retries"
    );
}

#[tokio::test]
async fn a_cancel_during_a_limit_wait_ends_the_ci_read_cancelled_and_sends_nothing_more() {
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let limit = json_response_with_header(
        429,
        "retry-after: 7",
        &json!({ "message": "Too many requests" }),
    );
    let ci = scripted_http_server_in_turn(repository_ci_routes_answering_runs_502(vec![
        limit,
        pr502_runs_answer(),
    ]));
    let client = client();
    let capture = ThreadLogCapture::start();
    let (read, batches) = repository_ci_with(
        &client,
        &ci.base,
        &state,
        None,
        &|_| {
            cancel_project_pull(&state);
            Box::pin(async { Err(GithubFailure::Cancelled) })
        },
        1,
    )
    .await;
    let lines = github_read_lines(&capture);
    assert_eq!(read.err(), Some(GithubFailure::Cancelled));
    assert!(batches.is_empty());
    assert_eq!(
        ci.raw_requests().len(),
        1,
        "nothing is sent after the cancel"
    );
    assert_eq!(lines.len(), 1, "one line for the one read: {lines:?}");
    assert_eq!(
        read_field(&lines[0], "outcome"),
        "cancelled",
        "{}",
        lines[0]
    );

    // A wait that fails for its own reason, not a cancel, also ends the read.
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(repository_ci_routes_answering_runs_502(vec![
        too_many_requests(7),
        pr502_runs_answer(),
    ]));
    let (read, batches) = repository_ci_with(
        &client,
        &ci.base,
        &state,
        None,
        &|_| Box::pin(async { Err(GithubFailure::AuthRevoked) }),
        1,
    )
    .await;
    assert_eq!(read.err(), Some(GithubFailure::AuthRevoked));
    assert!(batches.is_empty());
    assert_eq!(
        ci.raw_requests().len(),
        1,
        "a failed wait ends the read; nothing is sent after it"
    );
}

const RUNS_501: &str = "GET /repos/octo-team/flow/actions/runs?branch=feature%2Fexport-csv";

fn too_many_requests(retry_after: u64) -> String {
    json_response_with_header(
        429,
        &format!("retry-after: {retry_after}"),
        &json!({ "message": "Too many requests" }),
    )
}

// The CI routes with PR_502's and PR_501's workflow runs each answering in turn as given.
fn ci_routes_answering_runs(
    runs_502: Vec<String>,
    runs_501: Vec<String>,
) -> Vec<(String, Vec<String>)> {
    let mut routes = repository_ci_routes_answering_runs_502(runs_502);
    routes
        .iter_mut()
        .find(|(route, _)| route == RUNS_501)
        .expect("PR_501's runs have a route")
        .1 = runs_501;
    routes
}

// The repository CI read at CI_LANES with `held` as its limit wait and clock, and the batches it
// handed the page, each also sent on `handed` as it is handed on.
async fn held_ci_read(
    client: &reqwest::Client,
    base: &str,
    state: &GithubSession,
    held: &HeldWait,
    handed: &tokio::sync::mpsc::UnboundedSender<Value>,
) -> (Result<GithubRepositoryCiRead, GithubFailure>, Vec<Value>) {
    let batches = Mutex::new(Vec::new());
    let read = repository_ci_fetch_impl(
        client,
        base,
        state,
        None,
        &|updates| {
            let batch = serde_json::to_value(updates).unwrap();
            lock_field(&batches).push(batch.clone());
            // The test may not listen; the batch is kept either way.
            let _ = handed.send(batch);
        },
        LimitClock::with_now(&|wait| held.wait(wait), &|| held.now()),
        CI_LANES,
    )
    .await;
    (read, batches.into_inner().unwrap())
}

#[tokio::test]
async fn a_saved_later_verdict_is_handed_on_after_the_earlier_read() {
    let tmp = TempDir::new("ci-cache-repository-saved-later");
    let path = ci_cache_in(&tmp);
    write_row(
        &path,
        "ci",
        &ci_cache_body(LOGIN, &[], json!({ "PR_501": pr501_entry() })),
    );
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(repository_ci_routes());
    // PR_501's saved verdict is ready while PR_502 still awaits its first answer.
    let (read, batches) = repository_ci_with(
        &client(),
        &ci.base,
        &state,
        Some(&path),
        &no_limit_wait,
        CI_LANES,
    )
    .await;
    assert_eq!(
        batches,
        repository_ci_batches(),
        "handed on in subject order"
    );
    assert_eq!(
        serde_json::to_value(read.expect("the read answers")).unwrap(),
        repository_ci_answer()
    );
    assert_eq!(ci_request_routes(&ci), [0, 1, 2], "only PR_502 is read");
}

#[tokio::test]
async fn a_spent_budget_one_lane_meets_stops_the_other() {
    let (mut answers, first_ci) = ci_order_answers();
    answers.truncate(first_ci);
    let stage = queued_http_server(answers);
    let state = connected_session();
    repositories_read_and_merged(
        &client(),
        &stage.base,
        &state,
        &shared_installation_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    assert!(
        lock_field(&state.repository_ci_pending)
            .as_ref()
            .expect("the CI read is owed")
            .budget
            .is_some(),
        "the combined budget carries into the CI read"
    );
    // Without the Actions read each pull request's first request is its commit list.
    let (a503, b503) = (
        "GET /repos/octo-team/a/pulls/503/commits?per_page=100&page=1",
        "GET /repos/octo-team/b/pulls/503/commits?per_page=100&page=1",
    );
    let below_reserve = json_response_with_header(
        500,
        &format!(
            "x-ratelimit-resource: core\r\nx-ratelimit-remaining: 49\r\nx-ratelimit-reset: {RESET_S}"
        ),
        &json!({}),
    );
    let ci = scripted_http_server_in_turn(vec![
        (a503.to_string(), vec![below_reserve]),
        (
            b503.to_string(),
            vec![too_many_requests(2), ok(&commits(&[OID_110.into()]))],
        ),
    ]);
    let (held, mut calls) = HeldWait::new();
    let (handed, mut batches_handed) = tokio::sync::mpsc::unbounded_channel();
    let client = client();
    let control = async {
        calls.recv().await.expect("PR_B503 waits");
        batches_handed.recv().await.expect("PR_A503 is handed on");
        held.release();
    };
    let ((read, batches), ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            held_ci_read(&client, &ci.base, &state, &held, &handed),
            control
        )
    })
    .await
    .expect("the read never ended");
    assert_eq!(held.calls(), [Duration::from_secs(2)]);
    let unreadable = json!({"id":"PR_A503","ci":ci_kind("unreadable")});
    assert_eq!(batches, [json!([unreadable])]);
    let answer = serde_json::to_value(read.expect("a spent budget answers")).unwrap();
    let mut updates = vec![unreadable];
    updates.extend(
        ["PR_B503", "PR_A502", "PR_B504", "PR_A501"]
            .map(|id| json!({"id":id,"ci":budget_exhausted(RESET)})),
    );
    assert_eq!(answer["updates"], json!(updates));
    assert_eq!(
        answer["repositories"],
        json!([
            {"repositoryId":"R_A","ciBudgetReset":RESET},
            {"repositoryId":"R_B","ciBudgetReset":RESET}
        ])
    );
    assert_eq!(
        answer["qualityLimits"],
        json!(["R_A", "R_B"].map(|id| json!({
            "repositoryId":id,"reason":"reserve","stages":["ci"],
            "reset":RESET,"retryAfterSeconds":null
        })))
    );
    let mut lines = ci.request_lines();
    lines.sort();
    assert_eq!(lines, [a503, b503]);
}

#[tokio::test]
async fn a_limit_wait_holds_the_other_lane() {
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(ci_routes_answering_runs(
        vec![too_many_requests(1), pr502_runs_answer()],
        vec![
            too_many_requests(2),
            json_response(200, &repository_fixture()["rest"]["pr501Runs"]),
        ],
    ));
    let (held, mut calls) = HeldWait::new();
    let (handed, _batches_handed) = tokio::sync::mpsc::unbounded_channel();
    let client = client();
    let control = async {
        calls.recv().await.expect("one lane waits");
        // A lane reads the clock and then tries the gate with nothing awaited between, so after
        // two reads the second lane has met the held gate.
        held.clock_reads(2).await;
        assert_eq!(
            ci.raw_requests().len(),
            2,
            "both pull requests were in flight, and nothing is sent during the held wait"
        );
        assert_eq!(held.peak(), 1, "the second wait queues behind the first");
        held.advance(Duration::from_secs(3));
        held.release();
    };
    let ((read, batches), ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            held_ci_read(&client, &ci.base, &state, &held, &handed),
            control
        )
    })
    .await
    .expect("the read never ended");
    let (one, two) = (Duration::from_secs(1), Duration::from_secs(2));
    let waits = held.calls();
    assert!(
        matches!(
            waits[..],
            [free, Duration::ZERO] if free == one || free == two
        ),
        "the lane that found the gate free waits exactly what GitHub named, the other none once \
         its own time has passed: {waits:?}"
    );
    assert_eq!(batches, repository_ci_batches());
    assert_eq!(
        serde_json::to_value(read.expect("both retries read")).unwrap(),
        repository_ci_answer()
    );
    let routes = ci_request_routes(&ci);
    assert_eq!(routes.len(), 8, "{routes:?}");
    let (pr502, pr501): (Vec<usize>, Vec<usize>) = routes.into_iter().partition(|at| *at < 3);
    assert_eq!(
        pr502,
        [0, 0, 1, 2],
        "PR_502: runs, runs, check runs, statuses"
    );
    assert_eq!(
        pr501,
        [3, 3, 4, 5],
        "PR_501: runs, runs, check runs, statuses"
    );
}

#[tokio::test]
async fn a_wait_queued_behind_the_other_lanes_wait_waits_only_what_is_left() {
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(ci_routes_answering_runs(
        vec![too_many_requests(2), pr502_runs_answer()],
        vec![
            too_many_requests(2),
            json_response(200, &repository_fixture()["rest"]["pr501Runs"]),
        ],
    ));
    let (held, mut calls) = HeldWait::new();
    let (handed, _batches_handed) = tokio::sync::mpsc::unbounded_channel();
    let client = client();
    let control = async {
        calls.recv().await.expect("one lane waits");
        // A lane reads the clock and then tries the gate with nothing awaited between, so after
        // two reads the second lane has met the held gate.
        held.clock_reads(2).await;
        held.advance(Duration::from_secs(1));
        held.release();
    };
    let ((read, _), ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(
            held_ci_read(&client, &ci.base, &state, &held, &handed),
            control
        )
    })
    .await
    .expect("the read never ended");
    assert_eq!(
        held.calls(),
        [Duration::from_secs(2), Duration::from_secs(1)],
        "the queued wait waits only what is left of the two seconds GitHub named"
    );
    assert_eq!(
        serde_json::to_value(read.expect("both retries read")).unwrap(),
        repository_ci_answer()
    );
}

#[tokio::test]
async fn a_revoked_answer_in_the_later_lane_ends_the_read_at_once() {
    let stage = queued_http_server(repository_issue_answers(&repository_fixture()));
    let state = connected_session();
    read_repository_owing_ci(&stage.base, &state).await;
    let ci = scripted_http_server_in_turn(ci_routes_answering_runs(
        vec![too_many_requests(1)],
        vec![json_response(401, &json!({}))],
    ));
    // Never released: PR_502's wait ends only if the refusal ends the read.
    let (held, _calls) = HeldWait::new();
    let (handed, _batches_handed) = tokio::sync::mpsc::unbounded_channel();
    let client = client();
    let (read, _) = tokio::time::timeout(
        Duration::from_secs(10),
        held_ci_read(&client, &ci.base, &state, &held, &handed),
    )
    .await
    .expect("the refusal did not end the read");
    assert_eq!(read.err(), Some(GithubFailure::AuthRevoked));
    let lines = ci.request_lines();
    let sent = |route: &str| lines.iter().filter(|line| line.starts_with(route)).count();
    assert_eq!(sent(RUNS_501), 1, "{lines:?}");
    // The refusal may land before PR_502's request is received.
    assert!(sent(PR502_RUNS) <= 1, "{lines:?}");
    assert_eq!(lines.len(), sent(RUNS_501) + sent(PR502_RUNS), "{lines:?}");
    let waits = held.calls();
    assert!(
        waits.is_empty() || waits == [Duration::from_secs(1)],
        "{waits:?}"
    );
}

#[tokio::test]
async fn repository_list_failures_carry_the_repository_they_name() {
    let wire = |failure: &GithubRepositoriesFailure| serde_json::to_value(failure).unwrap();

    let mut refs = aggregate_refs();
    refs[0].installation_id = 0;
    let server = queued_http_server(vec![]);
    let refused = repositories_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &refs,
        &|_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(
        wire(&refused),
        json!({"kind": "bad-repository-ref", "repositoryIndex": null})
    );

    // The second repository has Issues turned off: the failure names it by its place in the list.
    let mut answers = aggregate_answers(false);
    answers[4] = with_aggregate_budget(vec![json_response(
        200,
        &json!({"total_count":2,"repositories":[{
            "node_id":"R_B","full_name":"octo-team/b","private":true,"archived":false,"has_issues":false
        }]}),
    )])
    .remove(0);
    answers.truncate(5);
    let server = queued_http_server(answers);
    let disabled = repositories_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &aggregate_refs(),
        &|_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(
        wire(&disabled),
        json!({"kind": "repository-issues-disabled", "repositoryIndex": 1})
    );
}

#[test]
fn the_estimate_follows_the_issue_query_closing_limit() {
    assert!(REPOSITORY_ISSUES_QUERY.contains("closedByPullRequestsReferences(first:10,"));
    assert_eq!(CLOSING_PRS_READ, 10);
}

// Every load-slot read of the repository family takes the credential before it asks GitHub
// anything, so a session holding none, or one whose token has lapsed, is refused with no request.
#[tokio::test]
async fn a_repository_read_without_a_live_credential_asks_nothing() {
    let server = queued_http_server(repository_issue_answers(&repository_fixture()));
    for read in 0..3 {
        for lapsed in [false, true] {
            let state = if lapsed {
                let state = connected_session();
                lock_field(&state.cell).current.as_mut().unwrap().expires_at = SystemTime::now();
                state
            } else {
                GithubSession::default()
            };
            let refusal = match read {
                0 => repositories_impl(&client(), &server.base, &state, &|_| {})
                    .await
                    .err(),
                1 => repository_fetch_impl(
                    &client(),
                    &server.base,
                    &state,
                    101,
                    "R_REPOSITORY",
                    &|_| {},
                )
                .await
                .err(),
                _ => repositories_fetch_impl(
                    &client(),
                    &server.base,
                    &state,
                    &aggregate_refs(),
                    &|_| {},
                )
                .await
                .err()
                .map(|failure| failure.failure),
            };
            let expected = if lapsed {
                GithubFailure::AuthExpired
            } else {
                GithubFailure::NotConnected
            };
            assert_eq!(refusal, Some(expected), "read {read}, lapsed {lapsed}");
        }
    }
    assert!(
        server.raw_requests().is_empty(),
        "a read with no live credential asks GitHub nothing"
    );
}

// A staged read with work owed reaches the credential: a token that lapsed since the read that
// left the work is refused locally, so the stage asks GitHub nothing.
#[tokio::test]
async fn a_repository_stage_read_without_a_live_credential_asks_nothing() {
    for stage in ["merged", "ci"] {
        let server = queued_http_server(repository_issue_answers(&repository_fixture()));
        let state = connected_session();
        if stage == "merged" {
            repository_fetch_impl(
                &client(),
                &server.base,
                &state,
                101,
                "R_REPOSITORY",
                &|_| {},
            )
            .await
            .unwrap();
        } else {
            repository_read_and_merged(
                &client(),
                &server.base,
                &state,
                101,
                "R_REPOSITORY",
                &|_| {},
            )
            .await
            .unwrap();
        }
        let sent = server.raw_requests().len();
        lock_field(&state.cell).current.as_mut().unwrap().expires_at = SystemTime::now();
        let refused = if stage == "merged" {
            repository_merged_fetch_impl(&client(), &server.base, &state)
                .await
                .err()
        } else {
            repository_ci_fetch_impl(
                &client(),
                &server.base,
                &state,
                None,
                &|_| {},
                LimitClock::real(&no_limit_wait),
                1,
            )
            .await
            .err()
        };
        assert_eq!(refused, Some(GithubFailure::AuthExpired), "{stage}");
        assert_eq!(
            server.raw_requests().len(),
            sent,
            "{stage}: a stage with no live credential asks GitHub nothing"
        );
    }
}
