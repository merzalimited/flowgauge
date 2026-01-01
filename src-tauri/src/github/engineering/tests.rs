use super::*;
use crate::github::github_instant_at;
use crate::github::project::ProjectEngineeringPending;
use crate::github::test_support::{
    client, connected_session, engineering_flow_answers, engineering_flow_fixture,
    engineering_flow_refs, engineering_flow_wire, every_grant, installations_body,
    json_response_with_header, queued_http_server, request_body, request_lines, serve_in_order,
    with_aggregate_budget, HeldServer, RESET, RESET_S, TOKEN,
};
use crate::sync::lock_field;
use crate::test_support::json_response;
use crate::time::now_ms;
use std::time::{Duration, SystemTime};

#[tokio::test]
async fn engineering_flow_reads_review_evidence_without_logins() {
    let fixture = engineering_flow_fixture();
    let pages: Vec<&Value> = fixture["pages"].as_array().unwrap().iter().collect();
    let server = queued_http_server(engineering_flow_answers(&fixture, &pages));
    let read = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &engineering_flow_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    assert!(repository_instant(&dto[0]["readAt"]).is_some());
    assert_eq!(dto[0]["repositoryId"], fixture["answer"][0]["repositoryId"]);
    assert_eq!(dto[0]["reviews"], fixture["answer"][0]["reviews"]);
    let text = dto.to_string().to_ascii_lowercase();
    for never in [
        "octo-author",
        "mona-reviewer",
        "review-bot",
        "login",
        "sentinel",
    ] {
        assert!(!text.contains(never), "the answer must not carry {never}");
    }
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 4);
    assert!(raw[0].starts_with("GET /rate_limit HTTP/1.1"));
    assert!(
        raw[1].starts_with("GET /user/installations/101/repositories?per_page=100&page=1 HTTP/1.1")
    );
    for (index, request) in raw[2..].iter().enumerate() {
        assert!(request.starts_with("POST /graphql HTTP/1.1"));
        let body: Value = serde_json::from_str(&request_body(request)).unwrap();
        assert_eq!(
            body["variables"],
            json!({"repositoryId":"R_REPOSITORY", "cursor":if index == 0 {Value::Null} else {json!("engineering-page-2")}})
        );
        let query = body["query"].as_str().unwrap();
        let compact: String = query.chars().filter(|c| !c.is_whitespace()).collect();
        assert_eq!(compact, "query($repositoryId:ID!,$cursor:String){node(id:$repositoryId){...onRepository{idnameWithOwnerpullRequests(first:50,after:$cursor,states:[OPEN,CLOSED,MERGED],orderBy:{field:CREATED_AT,direction:DESC}){totalCountpageInfo{hasNextPageendCursor}nodes{idnumberstateisDraftcreatedAtmergedAtclosedAtauthor{__typenamelogin}reviews(first:30){pageInfo{hasNextPage}nodes{statesubmittedAtauthor{__typenamelogin}}}draftEvents:timelineItems(first:20,itemTypes:[READY_FOR_REVIEW_EVENT,CONVERT_TO_DRAFT_EVENT]){pageInfo{hasNextPage}nodes{__typename...onReadyForReviewEvent{createdAt}...onConvertToDraftEvent{createdAt}}}}}}}}");
    }
    for request in &raw {
        assert!(request.contains(&format!("Bearer {TOKEN}")));
    }
}

// One pull request per case, each row worked by hand from its own wire node.
#[tokio::test]
async fn engineering_flow_review_clock_cases() {
    let fixture = engineering_flow_fixture();
    let cases = &fixture["clockCases"];
    let server = queued_http_server(engineering_flow_answers(&fixture, &[&cases["page"]]));
    let read = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &engineering_flow_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(dto[0]["reviews"]["status"], "read", "{dto}");
    let rows = dto[0]["reviews"]["pullRequests"].as_array().unwrap();
    let expected = cases["expected"].as_array().unwrap();
    assert_eq!(rows.len(), expected.len());
    for (row, case) in rows.iter().zip(expected) {
        assert_eq!(row, &case["pullRequest"], "case: {}", case["case"]);
    }
}

// A pull request opened ready after the command began, but before its repository was read,
// must not postdate that repository's `readAt`: the page turns it into a still-waiting time.
#[tokio::test]
async fn engineering_flow_read_instant_covers_pulls_opened_after_the_command_began() {
    let fixture = engineering_flow_fixture();
    let opened = github_instant_at(now_ms() + 2000);
    let mut page = fixture["pages"][0].clone();
    let mut pull = page["data"]["node"]["pullRequests"]["nodes"][0].clone();
    pull["isDraft"] = json!(false);
    pull["createdAt"] = json!(opened);
    let pulls = &mut page["data"]["node"]["pullRequests"];
    pulls["nodes"] = json!([pull]);
    pulls["totalCount"] = json!(1);
    pulls["pageInfo"] = json!({"hasNextPage":false, "endCursor":null});
    let server = serve_in_order(engineering_flow_answers(&fixture, &[&page]), Some(2));
    let state = connected_session();
    let native_client = client();
    let refs = engineering_flow_refs();
    let report = |_: GithubProjectProgress| {};
    let mut fetch = Box::pin(engineering_flow_fetch_impl(
        &native_client,
        &server.base,
        &state,
        &refs,
        &report,
    ));
    tokio::select! {
        result = &mut fetch => panic!("must reach the held pull request page: {:?}", result.err()),
        _ = server.wait_received() => {}
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        while github_now() < opened {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the clock did not reach the pull request's opening instant within 10 seconds");
    server.release();
    let dto = serde_json::to_value(fetch.await.unwrap()).unwrap();
    assert_eq!(dto[0]["reviews"]["status"], "read", "{dto}");
    let pull = &dto[0]["reviews"]["pullRequests"][0];
    assert_eq!(pull["readyAt"], json!(opened), "{dto}");
    let read_at = dto[0]["readAt"].as_str().unwrap();
    let latest = [
        "createdAt",
        "readyAt",
        "firstResponseAt",
        "mergedAt",
        "closedAt",
    ]
    .iter()
    .filter_map(|key| pull[key].as_str())
    .max()
    .unwrap();
    assert!(read_at >= latest, "readAt {read_at} precedes {latest}");
}

// GitHub's clock can run ahead of ours: a pull request opened and reviewed in that gap carries
// instants later than the local now, and the read's own instant must not precede them.
#[tokio::test]
async fn engineering_flow_read_instant_never_precedes_github_dates() {
    let fixture = engineering_flow_fixture();
    let opened = github_instant_at(now_ms() + 60_000);
    let reviewed = github_instant_at(now_ms() + 61_000);
    let mut page = fixture["pages"][0].clone();
    let mut pull = page["data"]["node"]["pullRequests"]["nodes"][0].clone();
    pull["isDraft"] = json!(false);
    pull["createdAt"] = json!(opened);
    pull["reviews"]["nodes"] = json!([{
        "state":"COMMENTED",
        "submittedAt":reviewed,
        "author":{"__typename":"User", "login":"mona-reviewer"}
    }]);
    let pulls = &mut page["data"]["node"]["pullRequests"];
    pulls["nodes"] = json!([pull]);
    pulls["totalCount"] = json!(1);
    pulls["pageInfo"] = json!({"hasNextPage":false, "endCursor":null});
    let server = queued_http_server(engineering_flow_answers(&fixture, &[&page]));
    let read = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &engineering_flow_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    assert_eq!(dto[0]["reviews"]["status"], "read", "{dto}");
    let pull = &dto[0]["reviews"]["pullRequests"][0];
    assert_eq!(pull["readyAt"], json!(opened), "{dto}");
    assert_eq!(pull["firstResponseAt"], json!(reviewed), "{dto}");
    assert_eq!(pull["evidence"], "read", "{dto}");
    let read_at = dto[0]["readAt"].as_str().unwrap();
    assert!(
        read_at >= reviewed.as_str(),
        "readAt {read_at} precedes {reviewed}"
    );
}

fn engineering_flow_ref(repository_id: &str) -> GithubRepositoryRef {
    GithubRepositoryRef {
        installation_id: 101,
        repository_id: repository_id.into(),
    }
}

// Each case damages one field of an otherwise valid page, and the repository it came from is
// refused by name; the untouched page is the control that reads whole.
#[tokio::test]
async fn engineering_flow_refuses_partial_or_hostile_inventory() {
    let fixture = engineering_flow_fixture();
    let hostile = &fixture["hostile"];
    let control = engineering_flow_fetch_impl(
        &client(),
        &queued_http_server(engineering_flow_answers(&fixture, &[&hostile["page"]])).base,
        &connected_session(),
        &engineering_flow_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    let control = serde_json::to_value(control).unwrap();
    assert_eq!(control[0]["reviews"]["status"], "read", "{control}");
    let cases = hostile["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 6);
    for case in cases {
        let mut page = hostile["page"].clone();
        *page.pointer_mut(case["pointer"].as_str().unwrap()).unwrap() = case["value"].clone();
        let server = queued_http_server(engineering_flow_answers(&fixture, &[&page]));
        let read = engineering_flow_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            &engineering_flow_refs(),
            &|_| {},
        )
        .await
        .unwrap();
        let dto = serde_json::to_value(read).unwrap();
        assert_eq!(dto[0]["repositoryId"], "R_REPOSITORY", "{}", case["case"]);
        assert_eq!(dto[0]["reviews"], hostile["expected"], "{}", case["case"]);
        assert_eq!(server.raw_requests().len(), 3, "{}", case["case"]);
    }
}

// A refusal for one repository names only that repository and the others are still read; a lost
// or lapsed sign-in rejects the whole command, even after an earlier repository read well.
#[tokio::test]
async fn engineering_flow_rejects_auth_failures_and_names_repository_failures() {
    let mut fixture = engineering_flow_fixture();
    fixture["inventory"] = fixture["multiInventory"].clone();
    let page = fixture["hostile"]["page"].clone();
    let refs = |ids: &[&str]| -> Vec<GithubRepositoryRef> {
        ids.iter().map(|id| engineering_flow_ref(id)).collect()
    };

    let server = queued_http_server(engineering_flow_wire(vec![
        json_response(200, &fixture["inventory"]),
        json_response(500, &json!({"message":"Server Error"})),
        json_response(404, &json!({"message":"Not Found"})),
        json_response(200, &page),
    ]));
    let read = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &refs(&["R_FAILS_500", "R_FAILS_404", "R_REPOSITORY"]),
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    let ids: Vec<&Value> = dto
        .as_array()
        .unwrap()
        .iter()
        .map(|read| &read["repositoryId"])
        .collect();
    assert_eq!(ids, ["R_FAILS_500", "R_FAILS_404", "R_REPOSITORY"]);
    assert_eq!(
        dto[0]["reviews"],
        json!({"status":"unavailable","reason":"read-failed","reset":null})
    );
    assert_eq!(
        dto[1]["reviews"],
        json!({"status":"unavailable","reason":"access","reset":null})
    );
    assert_eq!(dto[2]["reviews"]["status"], "read", "{dto}");
    assert_eq!(dto[2]["reviews"]["pullRequests"][0]["number"], 22);
    assert_eq!(server.raw_requests().len(), 5);

    let server = queued_http_server(engineering_flow_wire(vec![
        json_response(200, &fixture["inventory"]),
        json_response(200, &page),
        json_response(401, &json!({"message":"Bad credentials"})),
    ]));
    let state = connected_session();
    let refused = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &state,
        &refs(&["R_REPOSITORY", "R_FAILS_500"]),
        &|_| {},
    )
    .await
    .unwrap_err();
    assert_eq!(refused, GithubFailure::AuthRevoked);
    assert!(lock_field(&state.cell).current.is_none());
    assert_eq!(server.raw_requests().len(), 4);
}

// GitHub's allowance ends the review read two ways, a page answer that leaves the allowance
// below the reserve (the next page is then refused) and a rate-limited answer. Each names the
// budget and the reset instant GitHub gave, and the command itself still succeeds.
#[tokio::test]
async fn engineering_flow_budget_stop_names_the_reset_instant() {
    let inventory = json!({"total_count":1,"repositories":[{
        "node_id":"R_CAP_0","full_name":"octo-team/cap-0",
        "private":true,"archived":false,"has_issues":true
    }]});
    for stop in ["reserve", "rate-limit"] {
        let mut answers = engineering_flow_wire(vec![json_response(200, &inventory)]);
        answers.push(match stop {
            "reserve" => {
                with_aggregate_budget(vec![json_response(200, &engineering_flow_cap_page(0, 0))])
                    .remove(0)
                    .replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49")
            }
            _ => json_response_with_header(
                429,
                &format!("x-ratelimit-reset: {RESET_S}\r\nRetry-After: 60"),
                &json!({"message":"API rate limit exceeded"}),
            ),
        });
        let server = queued_http_server(answers);
        let read = engineering_flow_fetch_impl(
            &client(),
            &server.base,
            &connected_session(),
            &[engineering_flow_ref("R_CAP_0")],
            &|_| {},
        )
        .await
        .unwrap();
        let dto = serde_json::to_value(read).unwrap();
        assert_eq!(dto[0]["repositoryId"], "R_CAP_0", "{stop}");
        assert_eq!(
            dto[0]["reviews"],
            json!({"status":"unavailable","reason":"budget","reset":RESET}),
            "{stop}"
        );
        assert_eq!(server.raw_requests().len(), 3, "{stop}");
    }
}

fn engineering_flow_cap_page(repository: usize, page: usize) -> Value {
    json!({"data":{"node":{
        "id":format!("R_CAP_{repository}"),
        "nameWithOwner":format!("octo-team/cap-{repository}"),
        "pullRequests":{
            "totalCount":200,
            "pageInfo":{"hasNextPage":true,"endCursor":format!("cap-{repository}-{page}")},
            "nodes":[{
                "id":format!("PR_CAP_{repository}_{page}"),"number":page + 1,"state":"OPEN",
                "isDraft":false,"createdAt":"2026-08-01T09:00:00Z","mergedAt":null,"closedAt":null,
                "author":{"__typename":"User","login":"octo-author"},
                "reviews":{"pageInfo":{"hasNextPage":false},"nodes":[]},
                "draftEvents":{"pageInfo":{"hasNextPage":false},"nodes":[]}
            }]
        }
    }}})
}

// Hand-worked ledger: 300 requests are allowed in all. The rate-limit preflight and the one
// installation inventory take 2, leaving 298 page requests. Each repository asks for 4 pages
// (200 pull requests, one node a page), so 74 repositories use 296 and the 75th gets 2 pages
// before the cap refuses its third. That repository and the 5 after it, of 80, are request-cap.
#[tokio::test]
async fn engineering_flow_request_cap_names_later_repositories() {
    let inventory = json!({"total_count":80,"repositories":(0..80).map(|repository| json!({
        "node_id":format!("R_CAP_{repository}"),"full_name":format!("octo-team/cap-{repository}"),
        "private":true,"archived":false,"has_issues":true
    })).collect::<Vec<_>>()});
    let mut members = vec![json_response(200, &inventory)];
    for repository in 0..75 {
        for page in 0..if repository < 74 { 4 } else { 2 } {
            members.push(json_response(
                200,
                &engineering_flow_cap_page(repository, page),
            ));
        }
    }
    let server = queued_http_server(engineering_flow_wire(members));
    let refs: Vec<GithubRepositoryRef> = (0..80)
        .map(|repository| engineering_flow_ref(&format!("R_CAP_{repository}")))
        .collect();
    let read = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &refs,
        &|_| {},
    )
    .await
    .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    let reads = dto.as_array().unwrap();
    assert_eq!(reads.len(), 80);
    for (repository, read) in reads.iter().enumerate() {
        assert_eq!(read["repositoryId"], format!("R_CAP_{repository}"));
        if repository < 74 {
            assert_eq!(read["reviews"]["status"], "read", "{repository}");
            assert_eq!(read["reviews"]["capped"], true, "{repository}");
        } else {
            assert_eq!(
                read["reviews"],
                json!({"status":"unavailable","reason":"request-cap","reset":null}),
                "{repository}"
            );
        }
    }
    assert_eq!(server.raw_requests().len(), 300);
}

// The fixture's review read, then its change read: the installations page, the deployments
// page, the statuses answer, the closed pull requests page, and the traced pull requests'
// commit lists, latest merge first.
fn change_flow_answers(fixture: &Value, changes: &Value) -> Vec<String> {
    let mut members = vec![json_response(200, &fixture["inventory"])];
    members.extend(
        fixture["pages"]
            .as_array()
            .unwrap()
            .iter()
            .chain(["installations", "deployments", "statuses", "pulls"].map(|key| &changes[key]))
            .chain(["23", "20"].map(|number| &changes["commits"][number]))
            .map(|answer| json_response(200, answer)),
    );
    engineering_flow_wire(members)
}

async fn engineering_flow_dto(answers: Vec<String>) -> (Value, HeldServer) {
    let server = queued_http_server(answers);
    let read = engineering_flow_fetch_impl(
        &client(),
        &server.base,
        &connected_session(),
        &engineering_flow_refs(),
        &|_| {},
    )
    .await
    .unwrap();
    (serde_json::to_value(read).unwrap(), server)
}

#[tokio::test]
async fn engineering_flow_reads_change_evidence_without_people_or_code() {
    let fixture = engineering_flow_fixture();
    let (mut dto, server) =
        engineering_flow_dto(change_flow_answers(&fixture, &fixture["changes"])).await;
    assert!(
        repository_instant(&dto[0]["changes"]["readAt"]).is_some(),
        "{dto}"
    );
    dto[0]["readAt"] = fixture["answer"][0]["readAt"].clone();
    dto[0]["changes"]["readAt"] = fixture["answer"][0]["changes"]["readAt"].clone();
    assert_eq!(dto, fixture["answer"]);
    let text = dto.to_string();
    for never in [
        "mona",
        "web flow",
        "web-flow",
        "@sentinel.example",
        "sentinel",
        "octo-author",
        "deploy-bot",
        "login",
        "prod-eu-west",
        "payload",
    ] {
        assert!(
            !text.to_ascii_lowercase().contains(never),
            "the answer must not carry {never}"
        );
    }
    for never in ["PRODUCTION", "D_"] {
        assert!(!text.contains(never), "the answer must not carry {never}");
    }
    let longest_hex = text
        .split(|c: char| !c.is_ascii_hexdigit())
        .map(str::len)
        .max()
        .unwrap();
    assert!(longest_hex < 40, "the answer must not carry a commit id");
    let raw = server.raw_requests();
    assert_eq!(
        request_lines(&server),
        [
            "GET /rate_limit HTTP/1.1",
            "GET /user/installations/101/repositories?per_page=100&page=1 HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "GET /user/installations?per_page=100&page=1 HTTP/1.1",
            "GET /repos/octo-team/flow/deployments?per_page=100&page=1 HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "GET /repos/octo-team/flow/pulls?state=closed&sort=created&direction=desc&per_page=100&page=1 HTTP/1.1",
            "GET /repos/octo-team/flow/pulls/23/commits?per_page=100&page=1 HTTP/1.1",
            "GET /repos/octo-team/flow/pulls/20/commits?per_page=100&page=1 HTTP/1.1",
        ]
    );
    let body: Value = serde_json::from_str(&request_body(&raw[6])).unwrap();
    assert_eq!(
        body["variables"],
        json!({"ids":["D_kwDOAAAE", "D_kwDOAAAD", "D_kwDOAAAB"]}),
        "only the production deployments' statuses are asked for"
    );
    let compact: String = body["query"]
        .as_str()
        .unwrap()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    assert_eq!(compact, "query($ids:[ID!]!){nodes(ids:$ids){...onDeployment{databaseIdcommitOidenvironmentstatuses(first:20){pageInfo{hasNextPage}nodes{statecreatedAt}}}}}");
    for request in &raw {
        assert!(request.contains(&format!("Bearer {TOKEN}")));
    }
}

// A connection that drops is named, whichever request of the ten it drops: the first reviews query,
// the installations list, the first deployments page, or both commit lists, which the change read
// reaches last. A server error still reads
// as a failed read, in `engineering_flow_rejects_auth_failures_and_names_repository_failures`.
#[tokio::test]
async fn engineering_flow_names_a_dropped_connection_unreachable() {
    let fixture = engineering_flow_fixture();
    let unreachable_changes =
        json!({"status":"unavailable","reason":"unreachable","reset":null,"deploymentsMissing":[]});
    // Answers kept before the connection drops, against the ten request lines the read above makes:
    // 2 drops the first reviews query, 4 the installations list, 5 the first deployments page, 8
    // both commit lists.
    for kept in [2, 4, 5, 8] {
        let mut answers = change_flow_answers(&fixture, &fixture["changes"]);
        answers.truncate(kept);
        let (dto, server) = engineering_flow_dto(answers).await;
        let lines = request_lines(&server);
        assert_eq!(lines.len(), kept, "{kept}: {lines:?}");
        if kept == 2 {
            assert_eq!(
                dto[0]["reviews"],
                json!({"status":"unavailable","reason":"unreachable","reset":null}),
                "{kept}: {dto}"
            );
        } else {
            assert_eq!(dto[0]["changes"], unreachable_changes, "{kept}: {dto}");
            assert_eq!(
                dto[0]["reviews"], fixture["answer"][0]["reviews"],
                "{kept}: the review evidence stands"
            );
        }
    }
}

// The owner's installation, named in another letter case, grants everything but Deployments:
// read, so the repository names that account and no deployment is asked for.
#[tokio::test]
async fn engineering_flow_names_accounts_without_deployments_read() {
    let fixture = engineering_flow_fixture();
    let mut changes = fixture["changes"].clone();
    changes["installations"] = installations_body(&[
        ("Octo-Team", every_grant()),
        ("other-labs", json!({ "deployments": "read" })),
    ]);
    let (dto, server) = engineering_flow_dto(change_flow_answers(&fixture, &changes)).await;
    assert_eq!(
        dto[0]["changes"],
        json!({"status":"unavailable","reason":"permission","reset":null,"deploymentsMissing":["Octo-Team"]})
    );
    assert_eq!(dto[0]["reviews"], fixture["answer"][0]["reviews"]);
    let lines = request_lines(&server);
    assert_eq!(lines.len(), 5, "{lines:?}");
    assert_eq!(
        lines[4],
        "GET /user/installations?per_page=100&page=1 HTTP/1.1"
    );
}

// Each case damages one answer of the change read, and the repository's change evidence is
// refused whole while its review evidence stands. An impossible committer date or a commit id
// that is no `Sha` costs only that pull request's commit times.
#[tokio::test]
async fn engineering_flow_refuses_hostile_change_evidence() {
    let fixture = engineering_flow_fixture();
    let hostile = &fixture["changes"]["hostile"];
    let cases = hostile["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 9);
    for case in cases {
        let mut changes = fixture["changes"].clone();
        *changes
            .pointer_mut(case["pointer"].as_str().unwrap())
            .unwrap() = case["value"].clone();
        let (dto, _) = engineering_flow_dto(change_flow_answers(&fixture, &changes)).await;
        assert_eq!(dto[0]["changes"], hostile["expected"], "{}", case["case"]);
        assert_eq!(
            dto[0]["reviews"], fixture["answer"][0]["reviews"],
            "{}",
            case["case"]
        );
    }
    let mut changes = fixture["changes"].clone();
    changes["commits"]["23"][1]["commit"]["committer"]["date"] = json!("2026-02-31T09:00:00Z");
    let (dto, _) = engineering_flow_dto(change_flow_answers(&fixture, &changes)).await;
    let mut expected = fixture["answer"][0]["changes"].clone();
    expected["readAt"] = dto[0]["changes"]["readAt"].clone();
    expected["merges"][1]["commits"] = json!("unreadable");
    expected["merges"][1]["committedAt"] = json!([]);
    assert_eq!(dto[0]["changes"], expected);
    for malformed in ["main", ""] {
        let mut changes = fixture["changes"].clone();
        changes["commits"]["23"][1]["sha"] = json!(malformed);
        let (dto, _) = engineering_flow_dto(change_flow_answers(&fixture, &changes)).await;
        let mut expected = fixture["answer"][0]["changes"].clone();
        expected["readAt"] = dto[0]["changes"]["readAt"].clone();
        expected["merges"][1]["commits"] = json!("unreadable");
        expected["merges"][1]["committedAt"] = json!([]);
        assert_eq!(dto[0]["changes"], expected, "sha {malformed:?}");
    }
}

// 2026-08-31T00:00:00Z: the generated histories below count back from it.
const CHANGE_T0_MS: i64 = 1_788_134_400_000;

fn change_at(minutes_before: i64) -> String {
    github_instant_at(CHANGE_T0_MS - minutes_before * 60_000)
}

fn change_sha(seed: usize) -> String {
    format!("{seed:040x}")
}

fn with_next(body: &Value) -> String {
    json_response_with_header(
        200,
        "Link: <https://api.github.com/next>; rel=\"next\"",
        body,
    )
}

// Deployment `i` is created `i` hours before T0 and its success, when read, follows five
// minutes later.
fn change_deployment(i: usize, sha: &str, production: bool) -> Value {
    json!({
        "id": 10_000 + i, "node_id": format!("D_LIMIT_{i}"), "sha": sha,
        "environment": if production { "live" } else { "qa" },
        "production_environment": production,
        "created_at": change_at(60 * i as i64)
    })
}

// The statuses answers for the production deployments, fifty to an answer; the deployment at
// `capped` has more statuses than one answer holds, and the one shown is a success.
fn change_statuses(production: &[(usize, &Value)], capped: Option<usize>) -> Vec<String> {
    production
        .chunks(50)
        .map(|batch| {
            let nodes: Vec<Value> = batch
                .iter()
                .map(|(i, deployment)| {
                    let (more, state, minutes) = if capped == Some(*i) {
                        (true, "SUCCESS", 60 * *i as i64 - 1)
                    } else {
                        (false, "SUCCESS", 60 * *i as i64 - 5)
                    };
                    json!({
                        "databaseId": deployment["id"], "commitOid": deployment["sha"],
                        "environment": deployment["environment"],
                        "statuses": {"pageInfo": {"hasNextPage": more},
                            "nodes": [{"state": state, "createdAt": change_at(minutes)}]}
                    })
                })
                .collect();
            json_response(200, &json!({"data": {"nodes": nodes}}))
        })
        .collect()
}

// Pull request `n` merged `merged` minutes before T0, an hour after it opened.
fn change_pull(n: usize, merged: i64) -> Value {
    json!({
        "number": n, "merge_commit_sha": change_sha(n),
        "created_at": change_at(merged + 60), "merged_at": change_at(merged)
    })
}

fn change_commits(seeds: std::ops::Range<usize>, committed: &str) -> Value {
    Value::Array(
        seeds
            .map(|seed| json!({"sha": change_sha(seed), "commit": {"committer": {"date": committed}}}))
            .collect(),
    )
}

// Hand-worked: 300 deployments over three full pages with a further one, the newest 101
// production and each the exact merge of pull request 300 - i, then one production
// deployment of #199 whose statuses run past one answer; 300 merged pull requests over three
// full pages with a further one, #n merged half an hour before deployment 300 - n was created.
// #1 merged before the oldest deployment read; 101 merges trace, #300 down to #200, and #200,
// the 101st by merge, is not read. #250's commit list is 250 long.
#[tokio::test]
async fn engineering_flow_change_history_limits() {
    let fixture = engineering_flow_fixture();
    let deployments: Vec<Value> = (0..300)
        .map(|i| match i {
            0..=100 => change_deployment(i, &change_sha(300 - i), true),
            101 => change_deployment(i, &change_sha(199), true),
            _ => change_deployment(i, &change_sha(1_000_000 + i), false),
        })
        .collect();
    let pulls: Vec<Value> = (1..=300)
        .rev()
        .map(|n| change_pull(n, 60 * (300 - n as i64) + 30))
        .collect();
    let mut members = vec![json_response(200, &fixture["inventory"])];
    members.extend(
        fixture["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|page| json_response(200, page)),
    );
    members.push(json_response(200, &fixture["changes"]["installations"]));
    members.extend(deployments.chunks(100).map(|page| with_next(&json!(page))));
    let production: Vec<(usize, &Value)> = deployments.iter().enumerate().take(102).collect();
    members.extend(change_statuses(&production, Some(101)));
    members.extend(pulls.chunks(100).map(|page| with_next(&json!(page))));
    for n in (201..=300).rev() {
        let committed = change_at(60 * (300 - n as i64) + 90);
        if n == 250 {
            members.push(with_next(&change_commits(0..100, &committed)));
            members.push(with_next(&change_commits(100..200, &committed)));
            members.push(json_response(200, &change_commits(200..250, &committed)));
        } else {
            members.push(json_response(200, &change_commits(n..n + 1, &committed)));
        }
    }
    let (dto, server) = engineering_flow_dto(engineering_flow_wire(members)).await;
    let changes = &dto[0]["changes"];
    assert_eq!(changes["status"], "read", "{changes}");
    assert_eq!(
        changes["deployments"],
        json!({"read":300, "capped":true, "oldestCreatedAt":change_at(60 * 299),
            "production":102, "statusesCapped":1})
    );
    assert_eq!(
        changes["pulls"],
        json!({"read":300, "capped":true, "oldestCreatedAt":change_at(60 * 299 + 90)})
    );
    let merges = changes["merges"].as_array().unwrap();
    assert_eq!(merges.len(), 300);
    let merge = |n: usize| &merges[300 - n];
    assert_eq!(
        *merge(200),
        json!({"number":200, "mergedAt":change_at(60 * 100 + 30), "trace":"traced",
            "deployedAt":change_at(60 * 100 - 5), "commits":"not-read", "committedAt":[]})
    );
    assert_eq!(merge(250)["commits"], "capped");
    assert_eq!(merge(250)["committedAt"], json!([]));
    assert_eq!(merge(201)["committedAt"], json!([change_at(60 * 99 + 90)]));
    let records = changes["productionDeployments"].as_array().unwrap();
    assert_eq!(records.len(), 102);
    assert_eq!(
        records[101],
        json!({"succeededAt":null, "statusesCapped":true})
    );
    for (i, record) in records.iter().take(101).enumerate() {
        assert_eq!(
            *record,
            json!({"succeededAt":change_at(60 * i as i64 - 5), "statusesCapped":false})
        );
    }
    assert_eq!(merge(199)["trace"], "statuses-capped");
    assert_eq!(merge(2)["trace"], "untraced");
    assert_eq!(merge(1)["trace"], "outside-history");
    assert_eq!(merges.iter().filter(|m| m["commits"] == "read").count(), 99);
    let lines = request_lines(&server);
    assert_eq!(lines.len(), 116, "{lines:?}");
    assert!(lines
        .iter()
        .all(|line| line.split(['?', '&', ' ']).all(|part| part != "page=4")));
    assert_eq!(
        lines.iter().filter(|l| l.contains("/commits?")).count(),
        102
    );
    assert!(lines.iter().all(|line| !line.contains("/pulls/200/")));
}

// GitHub's allowance runs below the reserve on #23's commit list, and the house ceiling of
// 300 requests falls among 100 traced pull requests' three-page commit lists: 9 requests
// precede them, so 97 lists are read whole and the 98th is refused. Each names its limit and
// keeps nothing the change read had gathered.
#[tokio::test]
async fn engineering_flow_change_read_stops_name_the_limit() {
    let fixture = engineering_flow_fixture();
    let mut answers = change_flow_answers(&fixture, &fixture["changes"]);
    answers[8] = answers[8].replace("x-ratelimit-remaining: 500", "x-ratelimit-remaining: 49");
    let (dto, server) = engineering_flow_dto(answers).await;
    assert_eq!(
        dto[0]["changes"],
        json!({"status":"unavailable","reason":"budget","reset":RESET,"deploymentsMissing":[]})
    );
    assert_eq!(dto[0]["reviews"], fixture["answer"][0]["reviews"]);
    assert_eq!(server.raw_requests().len(), 9);

    let deployments: Vec<Value> = (0..100)
        .map(|i| change_deployment(i, &change_sha(100 - i), true))
        .collect();
    let mut members = vec![json_response(200, &fixture["inventory"])];
    members.extend(
        fixture["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|page| json_response(200, page)),
    );
    members.push(json_response(200, &fixture["changes"]["installations"]));
    members.push(json_response(200, &json!(deployments)));
    let production: Vec<(usize, &Value)> = deployments.iter().enumerate().collect();
    members.extend(change_statuses(&production, None));
    let pulls: Vec<Value> = (1..=100)
        .rev()
        .map(|n| change_pull(n, 60 * (100 - n as i64) + 30))
        .collect();
    members.push(json_response(200, &json!(pulls)));
    for n in (1..=100).rev() {
        let committed = change_at(60 * (100 - n as i64) + 90);
        let seed = 3 * n;
        members.push(with_next(&change_commits(seed..seed + 1, &committed)));
        members.push(with_next(&change_commits(seed + 1..seed + 2, &committed)));
        members.push(json_response(
            200,
            &change_commits(seed + 2..seed + 3, &committed),
        ));
    }
    let (dto, server) = engineering_flow_dto(engineering_flow_wire(members)).await;
    assert_eq!(
        dto[0]["changes"],
        json!({"status":"unavailable","reason":"request-cap","reset":null,"deploymentsMissing":[]})
    );
    assert_eq!(dto[0]["reviews"], fixture["answer"][0]["reviews"]);
    assert_eq!(server.raw_requests().len(), 300);
}

// The flow read takes the credential before its first request, so a session holding none, or one
// whose token has lapsed, is refused with no request.
#[tokio::test]
async fn an_engineering_flow_read_without_a_live_credential_asks_nothing() {
    let server = queued_http_server(vec![]);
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
        let refusal = engineering_flow_fetch_impl(
            &client(),
            &server.base,
            &state,
            &engineering_flow_refs(),
            &|_| {},
        )
        .await
        .err();
        assert_eq!(refusal, Some(expected));
    }
    assert!(
        server.raw_requests().is_empty(),
        "a flow read with no live credential asks GitHub nothing"
    );
}

// ---- The Project's form of the read ---------------------------------------------------------

// A session whose last Project read left these repositories' engineering read owed.
fn session_owing(repositories: impl IntoIterator<Item = (String, String)>) -> GithubSession {
    let state = connected_session();
    let epoch = lock_field(&state.cell).epoch;
    *lock_field(&state.project_engineering_pending) = Some(ProjectEngineeringPending {
        epoch,
        repositories: repositories
            .into_iter()
            .map(|(id, name_with_owner)| RepositoryConnectionIdentity {
                id,
                name_with_owner,
            })
            .collect(),
    });
    state
}

// The same wire answers as the repository read's, less the installation's repository list the
// Project read has no reference to find in: the answer is the repository read's own.
#[tokio::test]
async fn the_project_engineering_read_answers_as_the_repository_read_does() {
    let fixture = engineering_flow_fixture();
    let mut answers = change_flow_answers(&fixture, &fixture["changes"]);
    answers.remove(1);
    let server = queued_http_server(answers);
    let state = session_owing([("R_REPOSITORY".to_string(), "octo-team/flow".to_string())]);
    let read = project_engineering_fetch_impl(&client(), &server.base, &state, &|_| {})
        .await
        .unwrap();
    let mut dto = serde_json::to_value(read).unwrap();
    assert!(repository_instant(&dto[0]["readAt"]).is_some(), "{dto}");
    assert!(
        repository_instant(&dto[0]["changes"]["readAt"]).is_some(),
        "{dto}"
    );
    dto[0]["readAt"] = fixture["answer"][0]["readAt"].clone();
    dto[0]["changes"]["readAt"] = fixture["answer"][0]["changes"]["readAt"].clone();
    assert_eq!(dto, fixture["answer"]);
    assert_eq!(
        request_lines(&server),
        [
            "GET /rate_limit HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "GET /user/installations?per_page=100&page=1 HTTP/1.1",
            "GET /repos/octo-team/flow/deployments?per_page=100&page=1 HTTP/1.1",
            "POST /graphql HTTP/1.1",
            "GET /repos/octo-team/flow/pulls?state=closed&sort=created&direction=desc&per_page=100&page=1 HTTP/1.1",
            "GET /repos/octo-team/flow/pulls/23/commits?per_page=100&page=1 HTTP/1.1",
            "GET /repos/octo-team/flow/pulls/20/commits?per_page=100&page=1 HTTP/1.1",
        ]
    );
}

// Hand-worked ledger: 300 requests are allowed in all, for every repository together. The
// rate-limit preflight takes 1, leaving 299 page requests. Each repository asks for 4 pages (200
// pull requests, one node a page), so 74 repositories use 296 and the 75th gets 3 pages before
// the cap refuses its fourth. That repository and the 5 after it, of 80, are request-cap.
#[tokio::test]
async fn the_project_engineering_read_shares_one_request_cap() {
    let mut members = Vec::new();
    for repository in 0..75 {
        for page in 0..if repository < 74 { 4 } else { 3 } {
            members.push(json_response(
                200,
                &engineering_flow_cap_page(repository, page),
            ));
        }
    }
    let server = queued_http_server(engineering_flow_wire(members));
    let state = session_owing((0..80).map(|repository| {
        (
            format!("R_CAP_{repository}"),
            format!("octo-team/cap-{repository}"),
        )
    }));
    let read = project_engineering_fetch_impl(&client(), &server.base, &state, &|_| {})
        .await
        .unwrap();
    let dto = serde_json::to_value(read).unwrap();
    let reads = dto.as_array().unwrap();
    assert_eq!(reads.len(), 80);
    for (repository, read) in reads.iter().enumerate() {
        assert_eq!(read["repositoryId"], format!("R_CAP_{repository}"));
        if repository < 74 {
            assert_eq!(read["reviews"]["status"], "read", "{repository}");
            assert_eq!(read["reviews"]["capped"], true, "{repository}");
        } else {
            assert_eq!(
                read["reviews"],
                json!({"status":"unavailable","reason":"request-cap","reset":null}),
                "{repository}"
            );
        }
    }
    assert_eq!(server.raw_requests().len(), 300);
}
