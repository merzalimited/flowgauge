use super::*;
use crate::github::project::cancel_project_pull;
use crate::github::saved_sign_in::SavedSignIn;
use crate::github::sign_in::disconnect_impl;
use crate::github::test_support::{
    cache_row, client, connected_session, desktop_db_in, json_response_with_header,
    queued_http_server, read_json, request_body, seed_cache_rows, serve_in_order, usage_list_body,
    usage_list_entry, usage_list_pull_requests, usage_pull_request_answers,
    usage_pull_request_fixture, write_json, GITHUB_CACHE_SCHEMA, LOGIN, SAVED_FULL_READ_MS, TOKEN,
};
use crate::github::{
    cache, github_now, repository_instant, start_project_pull, CiEvidence, CiPermissions,
};
use crate::test_support::{json_response, TempDir, ThreadLogCapture};
use rusqlite::Connection;
use std::time::SystemTime;

#[tokio::test]
async fn usage_pull_requests_complete_identity_and_no_usage_upload() {
    let fixture = usage_pull_request_fixture();
    let server = queued_http_server(usage_pull_request_answers(&fixture));
    let read = usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .unwrap();
    let mut dto = serde_json::to_value(read).unwrap();
    assert!(repository_instant(&dto["readAt"]).is_some());
    dto.as_object_mut().unwrap().remove("readAt");
    assert_eq!(
        dto,
        json!({
            "repository": {"installationId":101,"id":"R_USAGE","nameWithOwner":"octocat/usage-demo","isPrivate":false,"isArchived":false,"hasIssues":false},
            "defaultBranch":"develop",
            "pullRequests":[
                {"id":"PR_OPEN","number":42,"title":"Open <work>","state":"OPEN","isDraft":true,"createdAt":"2026-09-01T10:00:00Z","closedAt":null,"mergedAt":null,"headRefName":"job/6","headRepository":{"id":"R_USAGE","nameWithOwner":"octocat/usage-demo"}},
                {"id":"PR_CLOSED","number":43,"title":"Closed work","state":"CLOSED","isDraft":false,"createdAt":"2026-09-02T10:00:00Z","closedAt":"2026-09-03T10:00:00Z","mergedAt":null,"headRefName":"deleted-branch","headRepository":null},
                {"id":"PR_MERGED","number":44,"title":"Fork work","state":"MERGED","isDraft":false,"createdAt":"2026-09-04T10:00:00Z","closedAt":"2026-09-05T10:00:00Z","mergedAt":"2026-09-05T10:00:00Z","headRefName":"feature","headRepository":{"id":"R_FORK","nameWithOwner":"fork-owner/usage-demo"}}
            ]
        })
    );
    assert!(!dto.to_string().contains("SENTINEL-REST-EXTRA"));
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 5);
    assert!(
        raw[0].starts_with("GET /user/installations/101/repositories?per_page=100&page=1 HTTP/1.1")
    );
    assert!(raw[1].starts_with("GET /repos/octocat/usage-demo HTTP/1.1"));
    assert_eq!(request_body(&raw[1]), "");
    assert!(raw[2].starts_with("POST /graphql HTTP/1.1"));
    let probe: Value = serde_json::from_str(&request_body(&raw[2])).unwrap();
    assert_eq!(probe["variables"], json!({"repositoryId":"R_USAGE"}));
    let compact: String = probe["query"]
        .as_str()
        .unwrap()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    assert_eq!(compact, "queryUsagePullRequestsChanged($repositoryId:ID!){node(id:$repositoryId){...onRepository{idnameWithOwnerpullRequests(first:100,states:[OPEN,CLOSED,MERGED],orderBy:{field:UPDATED_AT,direction:DESC}){totalCountpageInfo{hasNextPageendCursor}nodes{idnumbertitlestateisDraftcreatedAtclosedAtmergedAtupdatedAtheadRefNameheadRepository{idnameWithOwner}}}}}}");
    for (index, request) in raw[3..].iter().enumerate() {
        assert!(request.starts_with("POST /graphql HTTP/1.1"));
        let body: Value = serde_json::from_str(&request_body(request)).unwrap();
        assert_eq!(
            body["variables"],
            json!({"repositoryId":"R_USAGE", "cursor":if index == 0 {Value::Null} else {json!("usage-page-2")}})
        );
        let query = body["query"].as_str().unwrap();
        let compact: String = query.chars().filter(|c| !c.is_whitespace()).collect();
        assert_eq!(compact, "queryUsagePullRequests($repositoryId:ID!,$cursor:String){node(id:$repositoryId){...onRepository{idnameWithOwnerpullRequests(first:100,after:$cursor,states:[OPEN,CLOSED,MERGED],orderBy:{field:CREATED_AT,direction:ASC}){totalCountpageInfo{hasNextPageendCursor}nodes{idnumbertitlestateisDraftcreatedAtclosedAtmergedAtheadRefNameheadRepository{idnameWithOwner}}}}}}");
    }
    for request in &raw {
        assert!(request.contains(&format!("Bearer {TOKEN}")));
        for forbidden in [
            "defaultBranchRef",
            "SENTINEL-REST-EXTRA",
            "workingDirectory",
            "inputTokens",
            "model",
            "localUsage",
        ] {
            assert!(
                !request.contains(forbidden),
                "request must not contain {forbidden}"
            );
        }
    }
}

#[tokio::test]
async fn usage_pull_requests_refuse_partial_or_hostile_inventory() {
    let fixture = usage_pull_request_fixture();
    // Mutations of a hand-authored wire response, not values derived from the reader.
    let mut cases = Vec::new();
    for (label, path, value) in [
        (
            "unknown state",
            "/pages/0/data/node/pullRequests/nodes/0/state",
            json!("UNKNOWN"),
        ),
        (
            "unsafe number",
            "/pages/0/data/node/pullRequests/nodes/0/number",
            json!(9007199254740992_u64),
        ),
        (
            "zero number",
            "/pages/0/data/node/pullRequests/nodes/0/number",
            json!(0),
        ),
        (
            "invalid ID",
            "/pages/0/data/node/pullRequests/nodes/0/id",
            json!("bad id"),
        ),
        (
            "impossible date",
            "/pages/0/data/node/pullRequests/nodes/0/createdAt",
            json!("2026-02-30T10:00:00Z"),
        ),
        (
            "noncanonical date",
            "/pages/0/data/node/pullRequests/nodes/0/createdAt",
            json!("2026-09-01T10:00:00+00:00"),
        ),
        (
            "closed before created",
            "/pages/0/data/node/pullRequests/nodes/1/closedAt",
            json!("2026-09-01T10:00:00Z"),
        ),
        (
            "open terminal date",
            "/pages/0/data/node/pullRequests/nodes/0/closedAt",
            json!("2026-09-02T10:00:00Z"),
        ),
        (
            "closed missing terminal",
            "/pages/0/data/node/pullRequests/nodes/1/closedAt",
            Value::Null,
        ),
        (
            "closed merged date",
            "/pages/0/data/node/pullRequests/nodes/1/mergedAt",
            json!("2026-09-03T10:00:00Z"),
        ),
        (
            "merged missing terminal",
            "/pages/1/data/node/pullRequests/nodes/0/mergedAt",
            Value::Null,
        ),
        (
            "merged before created",
            "/pages/1/data/node/pullRequests/nodes/0/mergedAt",
            json!("2026-09-03T10:00:00Z"),
        ),
        (
            "merge after closure",
            "/pages/1/data/node/pullRequests/nodes/0/mergedAt",
            json!("2026-09-06T10:00:00Z"),
        ),
        (
            "empty branch",
            "/pages/0/data/node/pullRequests/nodes/0/headRefName",
            json!(""),
        ),
        (
            "invalid head identity",
            "/pages/0/data/node/pullRequests/nodes/0/headRepository/id",
            json!("bad id"),
        ),
        (
            "unsafe head path",
            "/pages/0/data/node/pullRequests/nodes/0/headRepository/nameWithOwner",
            json!("octocat/../outside"),
        ),
        (
            "wrong draft type",
            "/pages/0/data/node/pullRequests/nodes/0/isDraft",
            json!(1),
        ),
        (
            "wrong title type",
            "/pages/0/data/node/pullRequests/nodes/0/title",
            Value::Null,
        ),
        (
            "duplicate number",
            "/pages/1/data/node/pullRequests/nodes/0/number",
            json!(42),
        ),
    ] {
        let mut broken = fixture.clone();
        *broken.pointer_mut(path).unwrap() = value;
        let expected = if label == "duplicate number" {
            GithubFailure::InconsistentInventory
        } else {
            GithubFailure::BadPage
        };
        cases.push((
            label.to_string(),
            usage_pull_request_answers(&broken),
            expected,
            5,
        ));
    }
    for field in [
        "id",
        "number",
        "title",
        "state",
        "isDraft",
        "createdAt",
        "closedAt",
        "mergedAt",
        "headRefName",
        "headRepository",
    ] {
        let mut broken = fixture.clone();
        broken["pages"][0]["data"]["node"]["pullRequests"]["nodes"][0]
            .as_object_mut()
            .unwrap()
            .remove(field);
        let count = if field == "id" { 4 } else { 5 };
        let error = if field == "id" {
            GithubFailure::InconsistentInventory
        } else {
            GithubFailure::BadPage
        };
        cases.push((
            format!("missing {field}"),
            usage_pull_request_answers(&broken),
            error,
            count,
        ));
    }
    for (label, path, value, error, count) in [
        (
            "REST wrong id",
            "/metadata/node_id",
            json!("R_OTHER"),
            GithubFailure::InconsistentInventory,
            2,
        ),
        (
            "REST wrong name",
            "/metadata/full_name",
            json!("octocat/other"),
            GithubFailure::InconsistentInventory,
            2,
        ),
        (
            "REST malformed id",
            "/metadata/node_id",
            json!("bad id"),
            GithubFailure::BadPage,
            2,
        ),
        (
            "REST unsafe path",
            "/metadata/full_name",
            json!("octocat/.."),
            GithubFailure::BadPage,
            2,
        ),
        (
            "null default",
            "/metadata/default_branch",
            Value::Null,
            GithubFailure::BadPage,
            2,
        ),
        (
            "empty default",
            "/metadata/default_branch",
            json!(""),
            GithubFailure::BadPage,
            2,
        ),
        (
            "wrong default type",
            "/metadata/default_branch",
            json!(false),
            GithubFailure::BadPage,
            2,
        ),
        (
            "GraphQL wrong id",
            "/pages/0/data/node/id",
            json!("R_OTHER"),
            GithubFailure::InconsistentInventory,
            4,
        ),
        (
            "GraphQL later wrong name",
            "/pages/1/data/node/nameWithOwner",
            json!("octocat/other"),
            GithubFailure::InconsistentInventory,
            5,
        ),
        (
            "duplicate id",
            "/pages/1/data/node/pullRequests/nodes/0/id",
            json!("PR_OPEN"),
            GithubFailure::InconsistentInventory,
            5,
        ),
        (
            "changed total",
            "/pages/1/data/node/pullRequests/totalCount",
            json!(4),
            GithubFailure::InconsistentInventory,
            5,
        ),
        (
            "short final page",
            "/pages/1/data/node/pullRequests/nodes",
            json!([]),
            GithubFailure::InconsistentInventory,
            5,
        ),
        (
            "null node",
            "/pages/0/data/node/pullRequests/nodes/0",
            Value::Null,
            GithubFailure::InconsistentInventory,
            4,
        ),
        (
            "cursor loop",
            "/pages/1/data/node/pullRequests/pageInfo",
            json!({"hasNextPage":true,"endCursor":"usage-page-2"}),
            GithubFailure::BadPage,
            5,
        ),
        (
            "missing cursor",
            "/pages/0/data/node/pullRequests/pageInfo",
            json!({"hasNextPage":true,"endCursor":null}),
            GithubFailure::BadPage,
            4,
        ),
        (
            "probe wrong id",
            "/probe/data/node/id",
            json!("R_OTHER"),
            GithubFailure::InconsistentInventory,
            3,
        ),
        (
            "probe unknown state",
            "/probe/data/node/pullRequests/nodes/0/state",
            json!("UNKNOWN"),
            GithubFailure::BadPage,
            3,
        ),
        (
            "probe noncanonical update time",
            "/probe/data/node/pullRequests/nodes/0/updatedAt",
            json!("2026-09-05T10:00:00+00:00"),
            GithubFailure::BadPage,
            3,
        ),
    ] {
        let mut broken = fixture.clone();
        *broken.pointer_mut(path).unwrap() = value;
        cases.push((
            label.to_string(),
            usage_pull_request_answers(&broken),
            error,
            count,
        ));
    }
    let mut broken = fixture.clone();
    broken["probe"]["data"]["node"]["pullRequests"]["nodes"][1]
        .as_object_mut()
        .unwrap()
        .remove("updatedAt");
    cases.push((
        "probe missing update time".into(),
        usage_pull_request_answers(&broken),
        GithubFailure::BadPage,
        3,
    ));
    let mut broken = fixture.clone();
    broken["metadata"]
        .as_object_mut()
        .unwrap()
        .remove("default_branch");
    cases.push((
        "missing default".into(),
        usage_pull_request_answers(&broken),
        GithubFailure::BadPage,
        2,
    ));
    let mut broken = fixture.clone();
    broken["inventory"] = json!({"total_count":0,"repositories":[]});
    cases.push((
        "repository inaccessible".into(),
        usage_pull_request_answers(&broken),
        GithubFailure::RepositoryUnreadable,
        1,
    ));
    for (status, error) in [
        (301, GithubFailure::HttpStatus { status: 301 }),
        (403, GithubFailure::Forbidden),
        (401, GithubFailure::AuthRevoked),
    ] {
        let mut answers = usage_pull_request_answers(&fixture);
        answers[1] =
            json_response_with_header(status, "Location: https://evil.invalid/steal", &json!({}));
        cases.push((format!("metadata HTTP {status}"), answers, error, 2));
    }
    let mut answers = usage_pull_request_answers(&fixture);
    answers[1] = json_response_with_header(429, "Retry-After: 60", &json!({}));
    cases.push((
        "rate limit".into(),
        answers,
        GithubFailure::RateLimited {
            reset: None,
            retry: Some(60),
        },
        2,
    ));
    let mut answers = usage_pull_request_answers(&fixture);
    answers[4] = json_response(200, &json!({"data":null,"errors":[{"type":"FORBIDDEN"}]}));
    cases.push((
        "later page refused".into(),
        answers,
        GithubFailure::ProjectUnreadable,
        5,
    ));
    for (label, mut answers, expected, count) in cases {
        answers.truncate(count);
        let server = queued_http_server(answers);
        let state = connected_session();
        let result = usage_pull_requests_impl(
            &client(),
            &server.base,
            &state,
            None,
            101,
            "R_USAGE",
            &|_| {},
        )
        .await;
        let error = result.expect_err(&label);
        assert_eq!(error, expected, "{label}");
        assert_eq!(server.raw_requests().len(), count, "{label}");
        if expected == GithubFailure::AuthRevoked {
            assert!(lock_field(&state.cell).current.is_none());
        }
    }
    for (installation, repository) in [
        (0, "R_USAGE"),
        (JS_SAFE_INTEGER + 1, "R_USAGE"),
        (101, "bad id"),
    ] {
        let server = queued_http_server(vec![]);
        assert_eq!(
            usage_pull_requests_impl(
                &client(),
                &server.base,
                &connected_session(),
                None,
                installation,
                repository,
                &|_| {}
            )
            .await
            .unwrap_err(),
            GithubFailure::BadRepositoryRef
        );
        assert!(server.raw_requests().is_empty());
    }
    let server = serve_in_order(usage_pull_request_answers(&fixture), Some(4));
    let state = connected_session();
    let native_client = client();
    let report = |_: GithubProjectProgress| {};
    let mut read = Box::pin(usage_pull_requests_impl(
        &native_client,
        &server.base,
        &state,
        None,
        101,
        "R_USAGE",
        &report,
    ));
    tokio::select! {
        result = &mut read => panic!("must reach final held page before the cancel: {:?}",result.err()),
        _ = server.wait_received() => {}
    }
    cancel_project_pull(&state);
    server.release();
    assert_eq!(read.await.unwrap_err(), GithubFailure::Cancelled);
    assert_eq!(server.raw_requests().len(), 5);
}

#[test]
fn disconnect_removes_the_saved_pull_request_list() {
    let tmp = TempDir::new("usage-list-disconnect");
    let path = tmp.0.join("github-usage-pull-request-list.json");
    let temp = tmp.0.join("github-usage-pull-request-list.json.tmp");
    let state = connected_session();
    std::fs::write(&path, b"a saved list").unwrap();
    std::fs::write(&temp, b"left by a write that stopped").unwrap();
    assert_eq!(
        serde_json::to_value(disconnect_impl(&state, Some(&tmp.0))).unwrap(),
        json!([])
    );
    assert!(
        !path.exists(),
        "Disconnect deletes the saved pull request list"
    );
    assert!(!temp.exists(), "and the temp file a write left");

    // A list that cannot be removed is named in the answer, and the temp file is still removed.
    std::fs::create_dir(&path).unwrap();
    std::fs::write(&temp, b"left by a write that stopped").unwrap();
    assert_eq!(
        serde_json::to_value(disconnect_impl(&state, Some(&tmp.0))).unwrap(),
        json!(["usage_list"])
    );
    assert!(
        !temp.exists(),
        "the temp file is attempted when the list is not"
    );
}

// ---- The saved Usage pull request list ------------------------------------------------------

// The published file name, not the constant the code uses.
fn usage_list_in(tmp: &TempDir) -> std::path::PathBuf {
    tmp.0.join("github-usage-pull-request-list.json")
}

fn usage_list_temp_in(tmp: &TempDir) -> std::path::PathBuf {
    tmp.0.join("github-usage-pull-request-list.json.tmp")
}

// Another repository's list, saved beside it.
fn usage_list_other_entry() -> Value {
    json!({
        "installation_id": 202,
        "name_with_owner": "octocat/other",
        "is_private": true,
        "is_archived": false,
        "has_issues": true,
        "default_branch": "main",
        "read_at": "2026-09-12T08:00:00Z",
        "high_water": "2026-09-12T07:00:00Z",
        "full_read_ms": SAVED_FULL_READ_MS,
        "pull_requests": [
            {"id":"PR_OTHER","number":7,"title":"Other work","state":"OPEN","isDraft":false,"createdAt":"2026-09-10T10:00:00Z","closedAt":null,"mergedAt":null,"headRefName":"topic","headRepository":null}
        ]
    })
}

// A read of `name` under the node id `id`, one open pull request titled `title`.
fn usage_list_read(id: &str, name: &str, title: &str) -> UsagePullRequestRead {
    UsagePullRequestRead {
        repository: GithubRepositoryChoice {
            installation_id: 101,
            id: id.into(),
            name_with_owner: name.into(),
            is_private: false,
            is_archived: false,
            has_issues: false,
        },
        default_branch: Some("develop".into()),
        read_at: "2026-09-14T09:00:00Z".into(),
        pull_requests: vec![UsagePullRequest {
            id: "PR_NEW".into(),
            number: 45,
            title: title.into(),
            state: "OPEN".into(),
            is_draft: false,
            created_at: "2026-09-14T08:00:00Z".into(),
            closed_at: None,
            merged_at: None,
            head_ref_name: "job/7".into(),
            head_repository: None,
        }],
    }
}

// That read as the file keeps it, saved with no high-water mark at SAVED_FULL_READ_MS.
fn usage_list_read_entry(name: &str, title: &str) -> Value {
    json!({
        "installation_id": 101,
        "name_with_owner": name,
        "is_private": false,
        "is_archived": false,
        "has_issues": false,
        "default_branch": "develop",
        "read_at": "2026-09-14T09:00:00Z",
        "high_water": null,
        "full_read_ms": SAVED_FULL_READ_MS,
        "pull_requests": [
            {"id":"PR_NEW","number":45,"title":title,"state":"OPEN","isDraft":false,"createdAt":"2026-09-14T08:00:00Z","closedAt":null,"mergedAt":null,"headRefName":"job/7","headRepository":null}
        ]
    })
}

// A read begun under `state`, against a server that answers nothing.
async fn begun<'a>(
    client: &'a reqwest::Client,
    base: &'a str,
    state: &'a GithubSession,
) -> PullCtx<'a> {
    begin_pull(client, base, state, &|_| {}).await.unwrap()
}

// The label a save gets from a read begun under `state` that is still current.
async fn usage_list_store(
    state: &GithubSession,
    path: &Path,
    read: &UsagePullRequestRead,
) -> &'static str {
    let server = queued_http_server(vec![]);
    let native_client = client();
    let ctx = begun(&native_client, &server.base, state).await;
    store_usage_list_if_current(&ctx, path, read, None, SAVED_FULL_READ_MS)
}

fn usage_list_lines(capture: &ThreadLogCapture) -> Vec<String> {
    capture
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("github usage list:"))
        .collect()
}

#[test]
fn usage_list_returns_the_saved_list_only_to_its_sign_in() {
    let tmp = TempDir::new("usage-list-sign-in");
    let path = usage_list_in(&tmp);
    let state = connected_session();
    let capture = ThreadLogCapture::start();
    let lookup = |name: &str| usage_saved_impl(&state, Some(&path), name);

    write_json(
        &path,
        &usage_list_body(LOGIN, json!({ "R_USAGE": usage_list_entry() })),
    );
    let saved = lookup("OctoCat/Usage-Demo")
        .unwrap()
        .expect("the list saved under this sign-in, the name in any case");
    assert_eq!(
        serde_json::to_value(saved).unwrap(),
        json!({
            "login": LOGIN,
            "read": {
                "repository": {"installationId":101,"id":"R_USAGE","nameWithOwner":"octocat/usage-demo","isPrivate":false,"isArchived":false,"hasIssues":false},
                "defaultBranch": "develop",
                "readAt": "2026-09-13T09:00:00Z",
                "pullRequests": usage_list_pull_requests()
            }
        })
    );
    assert!(
        lookup("octocat/other").unwrap().is_none(),
        "no list is saved for another repository"
    );

    write_json(
        &path,
        &usage_list_body("hubot", json!({ "R_USAGE": usage_list_entry() })),
    );
    assert!(
        lookup("octocat/usage-demo").unwrap().is_none(),
        "a list saved under another sign-in is never returned"
    );
    assert!(
        usage_saved_impl(&state, None, "octocat/usage-demo")
            .unwrap()
            .is_none(),
        "with no data folder nothing is saved"
    );
    assert_eq!(
        usage_list_lines(&capture),
        [
            "github usage list: lookup=found",
            "github usage list: lookup=absent",
            "github usage list: lookup=other-sign-in",
            "github usage list: lookup=absent",
        ]
    );

    write_json(
        &path,
        &usage_list_body(LOGIN, json!({ "R_USAGE": usage_list_entry() })),
    );
    disconnect_impl(&state, None);
    // A real Disconnect forgets the saved sign-in (forget_in), which this state without persistence does not do.
    lock_field(&state.cell).saved = SavedSignIn::Forgotten;
    assert_eq!(
        lookup("octocat/usage-demo").unwrap_err(),
        GithubFailure::NotConnected,
        "after Disconnect there is no sign-in to return a list to"
    );
}

#[test]
fn usage_list_never_returns_a_file_it_cannot_read() {
    let tmp = TempDir::new("usage-list-corrupt");
    let path = usage_list_in(&tmp);
    let state = connected_session();
    let valid = usage_list_body(LOGIN, json!({ "R_USAGE": usage_list_entry() }));
    let edited = |edit: &dyn Fn(&mut Value)| {
        let mut body = valid.clone();
        edit(&mut body);
        serde_json::to_vec(&body).unwrap()
    };
    let mut padded = serde_json::to_vec(&valid).unwrap();
    padded.resize(32 * 1024 * 1024 + 1, b' ');
    let hostile: Vec<(&str, Vec<u8>)> = vec![
        ("a valid list padded with whitespace past 32 MiB", padded),
        ("unparsable", b"{\"version\":1,".to_vec()),
        ("another version", edited(&|b| b["version"] = json!(2))),
        (
            "login outside GitHub's shape",
            edited(&|b| b["login"] = json!("octo cat")),
        ),
        (
            "repository id outside GitHub's shape",
            edited(&|b| b["repositories"] = json!({ "bad id": usage_list_entry() })),
        ),
        (
            "installation id zero",
            edited(&|b| b["repositories"]["R_USAGE"]["installation_id"] = json!(0)),
        ),
        (
            "installation id past JavaScript's safe integers",
            edited(&|b| {
                b["repositories"]["R_USAGE"]["installation_id"] = json!(9_007_199_254_740_992_u64)
            }),
        ),
        (
            "unsafe repository name",
            edited(&|b| b["repositories"]["R_USAGE"]["name_with_owner"] = json!("octocat/..")),
        ),
        (
            "empty default branch",
            edited(&|b| b["repositories"]["R_USAGE"]["default_branch"] = json!("")),
        ),
        (
            "impossible read time",
            edited(&|b| b["repositories"]["R_USAGE"]["read_at"] = json!("2026-02-30T09:00:00Z")),
        ),
        (
            "high-water mark outside GitHub's shape",
            edited(&|b| b["repositories"]["R_USAGE"]["high_water"] = json!("2026-09-05 10:00:00")),
        ),
        (
            "a pull request GitHub could not have sent",
            edited(&|b| {
                b["repositories"]["R_USAGE"]["pull_requests"][0]["state"] = json!("UNKNOWN")
            }),
        ),
        (
            "duplicate pull request id",
            edited(&|b| b["repositories"]["R_USAGE"]["pull_requests"][1]["id"] = json!("PR_OPEN")),
        ),
        (
            "duplicate pull request number",
            edited(&|b| b["repositories"]["R_USAGE"]["pull_requests"][1]["number"] = json!(42)),
        ),
        (
            "two repositories named alike ignoring case",
            edited(&|b| {
                let mut twin = usage_list_other_entry();
                twin["name_with_owner"] = json!("OctoCat/Usage-Demo");
                b["repositories"]["R_OTHER"] = twin;
            }),
        ),
        ("unknown file field", edited(&|b| b["token"] = json!(TOKEN))),
        (
            "unknown repository field",
            edited(&|b| b["repositories"]["R_USAGE"]["title"] = json!("Saved title")),
        ),
        (
            "missing repository field",
            edited(&|b| {
                b["repositories"]["R_USAGE"]
                    .as_object_mut()
                    .unwrap()
                    .remove("full_read_ms");
            }),
        ),
    ];
    let capture = ThreadLogCapture::start();
    for (label, bytes) in &hostile {
        std::fs::write(&path, bytes).unwrap();
        assert!(usage_list::load_usage_list(&path).is_err(), "{label}");
        assert!(
            usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
                .unwrap()
                .is_none(),
            "{label}"
        );
    }
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(
        usage_list::load_usage_list(&path).is_err(),
        "a directory at the path"
    );
    assert!(usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
        .unwrap()
        .is_none());
    assert_eq!(
        usage_list_lines(&capture),
        vec!["github usage list: lookup=corrupt"; hostile.len() + 1],
        "each is logged as corrupt"
    );

    // The list those are edited from is returned.
    std::fs::remove_dir(&path).unwrap();
    write_json(&path, &valid);
    assert!(usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
        .unwrap()
        .is_some());
}

#[test]
fn usage_list_refuses_a_pull_request_with_an_unknown_key() {
    let tmp = TempDir::new("usage-list-unknown-pull-key");
    let path = usage_list_in(&tmp);
    let state = connected_session();
    let capture = ThreadLogCapture::start();
    let valid = usage_list_body(LOGIN, json!({ "R_USAGE": usage_list_entry() }));

    write_json(&path, &valid);
    assert!(
        usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
            .unwrap()
            .is_some(),
        "the valid list is found before the key is added"
    );

    let mut planted = valid.clone();
    planted["repositories"]["R_USAGE"]["pull_requests"][0]["planted"] = json!("x");
    write_json(&path, &planted);
    assert!(
        usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
            .unwrap()
            .is_none(),
        "a pull request entry outside the saved shape makes the whole file corrupt"
    );

    let mut planted = valid.clone();
    planted["repositories"]["R_USAGE"]["pull_requests"][0]["headRepository"]["planted"] =
        json!("x");
    write_json(&path, &planted);
    assert!(
        usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
            .unwrap()
            .is_none(),
        "a head repository outside the saved shape makes the whole file corrupt"
    );
    assert_eq!(
        usage_list_lines(&capture),
        [
            "github usage list: lookup=found",
            "github usage list: lookup=corrupt",
            "github usage list: lookup=corrupt",
        ]
    );
}

// With no session, a saved sign-in the start could not check, or none at all, still shows the list
// under the login the file was saved by; one GitHub ended or Disconnect forgot does not.
#[test]
fn usage_list_answers_without_a_session_while_the_saved_sign_in_is_offline() {
    let tmp = TempDir::new("usage-list-no-session");
    let path = usage_list_in(&tmp);
    let capture = ThreadLogCapture::start();
    let without_session = |saved: SavedSignIn| {
        let state = GithubSession::default();
        lock_field(&state.cell).saved = saved;
        usage_saved_impl(&state, Some(&path), "octocat/usage-demo")
    };

    write_json(
        &path,
        &usage_list_body("hubot", json!({ "R_USAGE": usage_list_entry() })),
    );
    for saved in [
        SavedSignIn::Unchecked,
        SavedSignIn::None,
        SavedSignIn::Remembered,
    ] {
        let answer = without_session(saved)
            .unwrap_or_else(|e| panic!("{saved:?}: refused {e:?}"))
            .unwrap_or_else(|| panic!("{saved:?}: no list"));
        assert_eq!(
            serde_json::to_value(answer).unwrap(),
            json!({
                "login": "hubot",
                "read": {
                    "repository": {"installationId":101,"id":"R_USAGE","nameWithOwner":"octocat/usage-demo","isPrivate":false,"isArchived":false,"hasIssues":false},
                    "defaultBranch": "develop",
                    "readAt": "2026-09-13T09:00:00Z",
                    "pullRequests": usage_list_pull_requests()
                }
            }),
            "{saved:?}: the list under the file's own login"
        );
    }
    for saved in [
        SavedSignIn::Ended,
        SavedSignIn::Forgotten,
        SavedSignIn::ForgetPending,
        SavedSignIn::ForgetFailed,
    ] {
        assert_eq!(
            without_session(saved).unwrap_err(),
            GithubFailure::NotConnected,
            "{saved:?}: no list once the saved sign-in is gone"
        );
    }

    std::fs::write(&path, b"{\"version\":1,").unwrap();
    assert!(
        without_session(SavedSignIn::Unchecked).unwrap().is_none(),
        "a file that cannot be read is never returned"
    );
    assert_eq!(
        usage_list_lines(&capture),
        [
            "github usage list: lookup=found sign-in=unchecked",
            "github usage list: lookup=found sign-in=none",
            "github usage list: lookup=found sign-in=remembered",
            "github usage list: lookup=corrupt sign-in=unchecked",
        ]
    );
}

#[test]
fn usage_list_save_merges_under_one_sign_in_owner_only() {
    let tmp = TempDir::new("usage-list-merge");
    let path = usage_list_in(&tmp);
    let save = |title: &str| {
        let read = usage_list_read("R_USAGE", "octocat/usage-demo", title);
        usage_list::write_usage_list(&path, LOGIN, &read, None, SAVED_FULL_READ_MS).unwrap()
    };

    assert!(save("New work"), "a first save, with no file");
    assert_eq!(
        read_json(&path),
        usage_list_body(
            LOGIN,
            json!({ "R_USAGE": usage_list_read_entry("octocat/usage-demo", "New work") })
        )
    );

    write_json(
        &path,
        &usage_list_body(LOGIN, json!({ "R_OTHER": usage_list_other_entry() })),
    );
    assert!(save("New work"));
    assert!(save("Renamed work"));
    assert_eq!(
        read_json(&path),
        usage_list_body(
            LOGIN,
            json!({
                "R_OTHER": usage_list_other_entry(),
                "R_USAGE": usage_list_read_entry("octocat/usage-demo", "Renamed work")
            })
        ),
        "another repository saved under this sign-in stays, and this one's entry is replaced"
    );

    write_json(
        &path,
        &usage_list_body("hubot", json!({ "R_OTHER": usage_list_other_entry() })),
    );
    assert!(save("New work"));
    assert_eq!(
        read_json(&path),
        usage_list_body(
            LOGIN,
            json!({ "R_USAGE": usage_list_read_entry("octocat/usage-demo", "New work") })
        ),
        "a list saved under another sign-in is replaced whole"
    );

    write_json(
        &path,
        &usage_list_body(
            LOGIN,
            json!({
                "R_OLD": usage_list_read_entry("OctoCat/Usage-Demo", "Old work"),
                "R_OTHER": usage_list_other_entry()
            }),
        ),
    );
    assert!(save("New work"));
    assert_eq!(
        read_json(&path),
        usage_list_body(
            LOGIN,
            json!({
                "R_OTHER": usage_list_other_entry(),
                "R_USAGE": usage_list_read_entry("octocat/usage-demo", "New work")
            })
        ),
        "a repository saved under this name with another id is dropped"
    );

    let temp = usage_list_temp_in(&tmp);
    std::fs::write(&temp, b"left by a write that never finished").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let world_readable = || std::fs::Permissions::from_mode(0o644);
        std::fs::set_permissions(&temp, world_readable()).unwrap();
        std::fs::set_permissions(&path, world_readable()).unwrap();
    }
    assert!(save("New work"));
    assert!(!temp.exists(), "the stale temp file is gone");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "owner-only, whatever the stale files said");
    }
}

#[tokio::test]
async fn usage_list_save_keeps_an_unreadable_file() {
    let tmp = TempDir::new("usage-list-unreadable");
    let path = usage_list_in(&tmp);
    let state = connected_session();
    let read = usage_list_read("R_USAGE", "octocat/usage-demo", "New work");

    std::fs::create_dir(&path).unwrap();
    assert_eq!(usage_list_store(&state, &path, &read).await, "unwritable");
    assert!(path.is_dir(), "a directory at the path is left as it is");
    std::fs::remove_dir(&path).unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let saved = serde_json::to_vec(&usage_list_body(
            LOGIN,
            json!({ "R_OTHER": usage_list_other_entry() }),
        ))
        .unwrap();
        std::fs::write(&path, &saved).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
        let label = usage_list_store(&state, &path, &read).await;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            label, "unwritable",
            "a file that cannot be read is not replaced"
        );
        assert_eq!(std::fs::read(&path).unwrap(), saved, "and keeps its bytes");
    }
}

#[tokio::test]
async fn usage_list_oversize_keeps_only_this_repository_or_nothing() {
    const MIB: usize = 1024 * 1024;
    let tmp = TempDir::new("usage-list-oversize");
    let path = usage_list_in(&tmp);
    let state = connected_session();
    let seventeen = "x".repeat(17 * MIB);
    let mut other = usage_list_other_entry();
    other["pull_requests"][0]["title"] = json!(seventeen);
    write_json(&path, &usage_list_body(LOGIN, json!({ "R_OTHER": other })));
    assert!(
        matches!(usage_list::load_usage_list(&path), Ok(Some(_))),
        "a 17 MiB list is under the limit"
    );

    let read = usage_list_read("R_USAGE", "octocat/usage-demo", &seventeen);
    assert_eq!(usage_list_store(&state, &path, &read).await, "written");
    assert_eq!(
        read_json(&path),
        usage_list_body(
            LOGIN,
            json!({ "R_USAGE": usage_list_read_entry("octocat/usage-demo", &seventeen) })
        ),
        "two 17 MiB lists are over the limit together, so only this repository's is kept"
    );

    let temp = usage_list_temp_in(&tmp);
    std::fs::write(&temp, b"left by a write that never finished").unwrap();
    let read = usage_list_read("R_USAGE", "octocat/usage-demo", &"x".repeat(33 * MIB));
    assert_eq!(usage_list_store(&state, &path, &read).await, "oversize");
    assert!(
        !path.exists() && !temp.exists(),
        "a list over the limit alone saves nothing and leaves no older list behind"
    );
}

#[tokio::test]
async fn usage_list_a_completed_read_saves_the_list() {
    let tmp = TempDir::new("usage-list-read");
    let path = usage_list_in(&tmp);
    let capture = ThreadLogCapture::start();
    let (earliest, before) = (github_now(), u64::try_from(now_ms()).unwrap());
    let server = queued_http_server(usage_pull_request_answers(&usage_pull_request_fixture()));
    let read = usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        Some(&path),
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .expect("the pull requests load");
    let (latest, after) = (github_now(), u64::try_from(now_ms()).unwrap());

    let mut saved = read_json(&path);
    let entry = saved["repositories"]["R_USAGE"].as_object_mut().unwrap();
    let read_at = entry.remove("read_at").unwrap();
    let full_read_ms = entry.remove("full_read_ms").unwrap();
    assert!(
        read_at
            .as_str()
            .is_some_and(|at| earliest.as_str() <= at && at <= latest.as_str()),
        "read when the read began: {read_at}"
    );
    assert_eq!(read_at, serde_json::to_value(&read).unwrap()["readAt"]);
    assert!(
        full_read_ms
            .as_u64()
            .is_some_and(|ms| (before..=after).contains(&ms)),
        "every pull request read now: {full_read_ms}"
    );
    assert_eq!(
        saved,
        json!({
            "version": 1,
            "login": "octocat",
            "repositories": {
                "R_USAGE": {
                    "installation_id": 101,
                    "name_with_owner": "octocat/usage-demo",
                    "is_private": false,
                    "is_archived": false,
                    "has_issues": false,
                    "default_branch": "develop",
                    "high_water": "2026-09-05T10:00:00Z",
                    "pull_requests": usage_list_pull_requests()
                }
            }
        })
    );

    let server = queued_http_server(usage_pull_request_answers(&usage_pull_request_fixture()));
    usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        None,
        101,
        "R_USAGE",
        &|_| {},
    )
    .await
    .expect("the pull requests load with no data folder");
    assert_eq!(
        usage_list_lines(&capture),
        [
            "github usage list: read=full save=written",
            "github usage list: read=full save=no-folder",
        ]
    );
}

#[tokio::test]
async fn usage_list_save_after_disconnect_supersede_or_cancel_writes_nothing() {
    let tmp = TempDir::new("usage-list-fence");
    let path = usage_list_in(&tmp);
    let read = usage_list_read("R_USAGE", "octocat/usage-demo", "New work");
    let server = queued_http_server(vec![]);
    let native_client = client();
    let store = |ctx: &PullCtx<'_>| {
        store_usage_list_if_current(ctx, &path, &read, None, SAVED_FULL_READ_MS)
    };

    let state = connected_session();
    let ctx = begun(&native_client, &server.base, &state).await;
    write_json(
        &path,
        &usage_list_body(LOGIN, json!({ "R_OTHER": usage_list_other_entry() })),
    );
    disconnect_impl(&state, Some(&tmp.0));
    assert!(!path.exists(), "Disconnect deletes the saved list");
    assert_eq!(store(&ctx), "not-current");
    assert!(
        !path.exists(),
        "and a read that finished before it saves none of its own"
    );

    let state = connected_session();
    let ctx = begun(&native_client, &server.base, &state).await;
    start_project_pull(&state);
    assert_eq!(store(&ctx), "not-current");
    assert!(!path.exists(), "a newer read superseded it");

    let state = connected_session();
    let ctx = begun(&native_client, &server.base, &state).await;
    cancel_project_pull(&state);
    assert_eq!(store(&ctx), "not-current");
    assert!(!path.exists(), "the read was cancelled");

    let state = connected_session();
    let ctx = begun(&native_client, &server.base, &state).await;
    assert_eq!(store(&ctx), "written");
    assert_eq!(
        read_json(&path),
        usage_list_body(
            LOGIN,
            json!({ "R_USAGE": usage_list_read_entry("octocat/usage-demo", "New work") })
        ),
        "the same read, still current, saves"
    );
}

// A Usage pull request read of R_USAGE under LOGIN with the saved list at `path`, and the
// requests the server received.
async fn usage_read_against(
    path: &Path,
    answers: Vec<String>,
) -> (Result<UsagePullRequestRead, GithubFailure>, Vec<String>) {
    let server = queued_http_server(answers);
    let read = usage_pull_requests_impl(
        &client(),
        &server.base,
        &connected_session(),
        Some(path),
        101,
        "R_USAGE",
        &|_| {},
    )
    .await;
    (read, server.raw_requests())
}

// The inventory, the metadata and `probe`, and nothing after it.
fn usage_probe_answers(fixture: &Value, probe: &Value) -> Vec<String> {
    vec![
        json_response(200, &fixture["inventory"]),
        json_response(200, &fixture["metadata"]),
        json_response(200, probe),
    ]
}

#[tokio::test]
async fn usage_pull_requests_repeat_read_fetches_only_what_changed() {
    let tmp = TempDir::new("usage-read-delta");
    let path = usage_list_in(&tmp);
    let fixture = usage_pull_request_fixture();
    let capture = ThreadLogCapture::start();

    let (first, raw) = usage_read_against(&path, usage_pull_request_answers(&fixture)).await;
    first.expect("the first load reads every pull request");
    assert_eq!(raw.len(), 5, "inventory, metadata, the probe and two pages");
    let saved = read_json(&path);
    assert_eq!(
        saved["repositories"]["R_USAGE"]["high_water"], "2026-09-05T10:00:00Z",
        "the probe's newest change"
    );
    let full_read_ms = saved["repositories"]["R_USAGE"]["full_read_ms"].clone();

    let (repeat, raw) = usage_read_against(
        &path,
        usage_probe_answers(&fixture, &fixture["repeat_probe"]),
    )
    .await;
    let read =
        serde_json::to_value(repeat.expect("the repeat load reads only the changes")).unwrap();
    assert_eq!(raw.len(), 3, "inventory, metadata and the probe alone");
    assert_eq!(
        read["pullRequests"],
        json!([
            {"id":"PR_OPEN","number":42,"title":"Open <work>","state":"OPEN","isDraft":true,"createdAt":"2026-09-01T10:00:00Z","closedAt":null,"mergedAt":null,"headRefName":"job/6","headRepository":{"id":"R_USAGE","nameWithOwner":"octocat/usage-demo"}},
            {"id":"PR_CLOSED","number":43,"title":"Closed work","state":"CLOSED","isDraft":false,"createdAt":"2026-09-02T10:00:00Z","closedAt":"2026-09-03T10:00:00Z","mergedAt":null,"headRefName":"deleted-branch","headRepository":null},
            {"id":"PR_MERGED","number":44,"title":"Fork work, renamed","state":"MERGED","isDraft":false,"createdAt":"2026-09-04T10:00:00Z","closedAt":"2026-09-05T10:00:00Z","mergedAt":"2026-09-05T10:00:00Z","headRefName":"feature","headRepository":{"id":"R_FORK","nameWithOwner":"fork-owner/usage-demo"}},
            {"id":"PR_NEW","number":45,"title":"New work","state":"OPEN","isDraft":false,"createdAt":"2026-09-08T10:00:00Z","closedAt":null,"mergedAt":null,"headRefName":"job/8","headRepository":{"id":"R_USAGE","nameWithOwner":"octocat/usage-demo"}}
        ])
    );
    let saved = read_json(&path);
    assert_eq!(
        saved["repositories"]["R_USAGE"]["high_water"],
        "2026-09-08T10:00:00Z"
    );
    assert_eq!(
        saved["repositories"]["R_USAGE"]["full_read_ms"], full_read_ms,
        "reading the changes is not reading every pull request"
    );
    assert_eq!(
        usage_list_lines(&capture),
        [
            "github usage list: read=full save=written",
            "github usage list: read=delta save=written",
        ]
    );
}

#[tokio::test]
async fn usage_pull_requests_whole_list_page_needs_no_walk() {
    let tmp = TempDir::new("usage-read-page");
    let path = usage_list_in(&tmp);
    let fixture = usage_pull_request_fixture();
    let mut probe = fixture["probe"].clone();
    let connection = &mut probe["data"]["node"]["pullRequests"];
    connection["pageInfo"] = json!({"hasNextPage":false,"endCursor":null});
    let mut open = fixture["pages"][0]["data"]["node"]["pullRequests"]["nodes"][0].clone();
    open["updatedAt"] = json!("2026-09-01T12:00:00Z");
    connection["nodes"].as_array_mut().unwrap().push(open);
    let capture = ThreadLogCapture::start();

    let (read, raw) = usage_read_against(&path, usage_probe_answers(&fixture, &probe)).await;
    let read = serde_json::to_value(read.expect("the probe is the whole list")).unwrap();
    assert_eq!(raw.len(), 3, "inventory, metadata and the probe alone");
    assert_eq!(
        read["pullRequests"],
        usage_list_pull_requests(),
        "every pull request, by number"
    );
    assert_eq!(
        usage_list_lines(&capture),
        ["github usage list: read=page save=written"]
    );
}

#[tokio::test]
async fn usage_pull_requests_fall_back_to_a_full_read() {
    const HOUR_MS: u64 = 60 * 60 * 1000;
    let tmp = TempDir::new("usage-read-fallback");
    let path = usage_list_in(&tmp);
    let fixture = usage_pull_request_fixture();
    let now = u64::try_from(now_ms()).unwrap();
    // The fixture's three pull requests, saved at the first probe's mark and read whole a
    // moment ago: the repeat probe brings this base up to date, so each case changes one thing.
    let file = |login: &str, edit: &dyn Fn(&mut Value)| {
        let mut entry = usage_list_entry();
        entry["high_water"] = json!("2026-09-05T10:00:00Z");
        entry["full_read_ms"] = json!(now);
        edit(&mut entry);
        serde_json::to_vec(&usage_list_body(login, json!({ "R_USAGE": entry }))).unwrap()
    };
    let probe = |edit: &dyn Fn(&mut Value)| {
        let mut probe = fixture["repeat_probe"].clone();
        edit(&mut probe["data"]["node"]["pullRequests"]);
        probe
    };
    let cases: Vec<(&str, Vec<u8>, Value)> = vec![
        (
            "GitHub counts a pull request the merge does not hold",
            file(LOGIN, &|_| {}),
            probe(&|c| c["totalCount"] = json!(5)),
        ),
        (
            "the page reaches back only to the high-water mark",
            file(LOGIN, &|e| e["high_water"] = json!("2026-09-03T10:00:00Z")),
            probe(&|_| {}),
        ),
        (
            "the page is out of update order",
            file(LOGIN, &|_| {}),
            probe(&|c| c["nodes"].as_array_mut().unwrap().swap(0, 1)),
        ),
        (
            "the page holds one id twice",
            file(LOGIN, &|_| {}),
            probe(&|c| {
                c["totalCount"] = json!(5);
                c["nodes"][2]["id"] = json!("PR_MERGED");
                c["nodes"][2]["number"] = json!(46);
            }),
        ),
        (
            "a changed pull request takes a saved one's number",
            file(LOGIN, &|_| {}),
            probe(&|c| c["nodes"][0]["number"] = json!(42)),
        ),
        (
            "every pull request was last read 25 hours ago",
            file(LOGIN, &|e| e["full_read_ms"] = json!(now - 25 * HOUR_MS)),
            probe(&|_| {}),
        ),
        (
            "every pull request was last read in the future",
            file(LOGIN, &|e| e["full_read_ms"] = json!(now + HOUR_MS)),
            probe(&|_| {}),
        ),
        (
            "the list was saved under another sign-in",
            file("hubot", &|_| {}),
            probe(&|_| {}),
        ),
        (
            "the list was read through another installation",
            file(LOGIN, &|e| e["installation_id"] = json!(202)),
            probe(&|_| {}),
        ),
        (
            "the list was saved under the repository's old name",
            file(LOGIN, &|e| e["name_with_owner"] = json!("octocat/old-demo")),
            probe(&|_| {}),
        ),
        (
            "the file cannot be read",
            b"{\"version\":1,".to_vec(),
            probe(&|_| {}),
        ),
    ];
    let capture = ThreadLogCapture::start();
    for (label, bytes, probe) in &cases {
        std::fs::write(&path, bytes).unwrap();
        let mut answers = usage_pull_request_answers(&fixture);
        answers[2] = json_response(200, probe);
        let (read, raw) = usage_read_against(&path, answers).await;
        let read = serde_json::to_value(read.expect(label)).unwrap();
        assert_eq!(raw.len(), 5, "{label}");
        let walk: Value = serde_json::from_str(&request_body(&raw[3])).unwrap();
        assert!(
            walk["query"]
                .as_str()
                .unwrap()
                .contains("orderBy:{field:CREATED_AT,direction:ASC}"),
            "{label}"
        );
        assert_eq!(
            walk["variables"],
            json!({"repositoryId":"R_USAGE","cursor":null}),
            "{label}"
        );
        assert_eq!(read["pullRequests"], usage_list_pull_requests(), "{label}");
    }
    let mut expected = vec!["github usage list: read=full save=written"; cases.len() - 1];
    expected.push("github usage list: read=full save=written file=corrupt");
    assert_eq!(usage_list_lines(&capture), expected);
}

// The Usage pull request read takes the credential before its first request, so a session
// holding none, or one whose token has lapsed, is refused with no request and saves nothing.
#[tokio::test]
async fn a_usage_read_without_a_live_credential_asks_nothing() {
    let server = queued_http_server(usage_pull_request_answers(&usage_pull_request_fixture()));
    let tmp = TempDir::new("usage-no-credential");
    let path = usage_list_in(&tmp);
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
        let refusal = usage_pull_requests_impl(
            &client(),
            &server.base,
            &state,
            Some(&path),
            101,
            "R_USAGE",
            &|_| {},
        )
        .await
        .err();
        assert_eq!(refusal, Some(expected));
    }
    assert!(
        server.raw_requests().is_empty(),
        "a Usage read with no live credential asks GitHub nothing"
    );
    assert!(!path.exists(), "a refused read saves no list");
}

// ---- The database both GitHub caches share ----------------------------------------------------

// What the lookup of octocat/usage-demo answers the page, a failure as its JSON.
fn saved_answer(state: &GithubSession, path: &Path) -> Result<Value, Value> {
    usage_saved_impl(state, Some(path), "octocat/usage-demo")
        .map(|saved| serde_json::to_value(saved).unwrap())
        .map_err(|failure| serde_json::to_value(failure).unwrap())
}

// octocat/usage-demo saved under LOGIN, as the payload holds it.
fn usage_list_payload() -> Vec<u8> {
    serde_json::to_vec(&usage_list_body(
        LOGIN,
        json!({ "R_USAGE": usage_list_entry() }),
    ))
    .unwrap()
}

// Mutation: drop the WAL pragma.
#[tokio::test]
async fn both_caches_share_one_wal_database_and_write_no_json() {
    let tmp = TempDir::new("desktop-db-both");
    let path = desktop_db_in(&tmp);
    let read = usage_list_read("R_USAGE", "octocat/usage-demo", "New work");
    assert_eq!(
        usage_list_store(&connected_session(), &path, &read).await,
        "written"
    );
    let permissions = CiPermissions::Read {
        checks_missing: vec![],
        actions_missing: vec![],
        statuses_missing: vec![],
    };
    let mut verdicts = cache::CiCache::new(cache::ci_fingerprint(LOGIN, &permissions).unwrap());
    verdicts.settle(
        "PR_73",
        "2026-08-10T15:40:00Z",
        &CiEvidence::Counted {
            failed_heads: 1,
            green: true,
        },
        SAVED_FULL_READ_MS,
    );
    assert!(cache::write_ci_cache(&path, verdicts).is_ok());

    let payload = |name: &str| -> Value {
        let bytes = cache_row(&path, name).unwrap_or_else(|| panic!("no {name} row"));
        serde_json::from_slice(&bytes).unwrap()
    };
    assert_eq!(payload("usage_list")["login"], LOGIN);
    assert_eq!(payload("ci")["fingerprint"]["login"], LOGIN);
    let conn = Connection::open(&path).unwrap();
    let journal: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    assert_eq!(journal, "wal");
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, 1);
    for name in [
        "github-ci-cache.json",
        "github-usage-pull-request-list.json",
    ] {
        assert!(!tmp.0.join(name).exists(), "{name} is not written");
    }
}

// Mutations: give only a newly created database mode 0644; give an existing one 0600.
#[cfg(unix)]
#[test]
fn new_database_files_are_owner_only_and_an_existing_mode_is_kept() {
    use std::os::unix::fs::PermissionsExt;
    let save = |path: &Path, title: &str| {
        let read = usage_list_read("R_USAGE", "octocat/usage-demo", title);
        assert!(matches!(
            usage_list::write_usage_list(path, LOGIN, &read, None, SAVED_FULL_READ_MS),
            Ok(true)
        ));
    };
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;

    let tmp = TempDir::new("desktop-db-mode");
    let path = desktop_db_in(&tmp);
    save(&path, "New work");
    assert!(cache_row(&path, "usage_list").is_some());

    // A reader that stays open keeps the -wal and -shm files in place after the save closes.
    let reader = Connection::open(&path).unwrap();
    reader.execute_batch("BEGIN").unwrap();
    let rows: i64 = reader
        .query_row("SELECT count(*) FROM github_cache", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 1);
    save(&path, "Renamed work");
    for name in [
        "desktop.sqlite3",
        "desktop.sqlite3-wal",
        "desktop.sqlite3-shm",
    ] {
        let file = tmp.0.join(name);
        assert!(file.exists(), "{name} exists while a reader is open");
        assert_eq!(mode(&file), 0o600, "{name} is owner-only");
    }

    let tmp = TempDir::new("desktop-db-kept-mode");
    let path = desktop_db_in(&tmp);
    seed_cache_rows(&path, &[("usage_list", &usage_list_payload())]);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    save(&path, "New work");
    assert_eq!(mode(&path), 0o644, "an existing database keeps its mode");
}

// Mutation: answer a busy database as no saved list.
#[test]
fn a_busy_database_is_reported_and_never_an_empty_list() {
    let tmp = TempDir::new("desktop-db-busy");
    let path = desktop_db_in(&tmp);
    seed_cache_rows(&path, &[("usage_list", &usage_list_payload())]);
    let unchecked = || {
        let state = GithubSession::default();
        lock_field(&state.cell).saved = SavedSignIn::Unchecked;
        state
    };

    // In exclusive locking mode the lock a write takes is kept until the connection closes.
    let holder = Connection::open(&path).unwrap();
    holder
        .pragma_update(None, "locking_mode", "EXCLUSIVE")
        .unwrap();
    holder
        .execute("UPDATE github_cache SET payload = payload", [])
        .unwrap();
    let busy = Err(json!({ "kind": "saved-data-busy" }));
    let signed_in = connected_session();
    assert_eq!(saved_answer(&signed_in, &path), busy, "signed in");
    assert_eq!(saved_answer(&unchecked(), &path), busy, "with no session");
    assert_eq!(
        disconnect_impl(&signed_in, Some(&tmp.0)),
        ["database_busy"],
        "Disconnect names the rows it could not clear"
    );

    drop(holder);
    for (label, state) in [
        ("signed in", connected_session()),
        ("with no session", unchecked()),
    ] {
        let saved = saved_answer(&state, &path)
            .unwrap_or_else(|e| panic!("{label}: refused {e} once the holder closed"));
        assert_eq!(
            saved["read"]["pullRequests"],
            usage_list_pull_requests(),
            "{label}: the list is still there once the holder closed"
        );
    }
}

// Mutations: remove the version check; ask for WAL before it.
#[test]
fn an_unreadable_or_newer_database_is_reported_and_kept() {
    let garbage = TempDir::new("desktop-db-garbage");
    std::fs::write(
        desktop_db_in(&garbage),
        "not a database, and not a list ".repeat(64),
    )
    .unwrap();

    let newer = TempDir::new("desktop-db-newer");
    let conn = Connection::open(desktop_db_in(&newer)).unwrap();
    conn.execute_batch(GITHUB_CACHE_SCHEMA).unwrap();
    conn.execute(
        "INSERT INTO github_cache(name, payload) VALUES ('usage_list', ?1)",
        [usage_list_payload()],
    )
    .unwrap();
    conn.pragma_update(None, "user_version", 2).unwrap();
    conn.close().unwrap();

    for (label, tmp) in [("garbage", garbage), ("version 2", newer)] {
        let path = desktop_db_in(&tmp);
        let before = std::fs::read(&path).unwrap();
        let state = connected_session();
        assert_eq!(
            saved_answer(&state, &path),
            Err(json!({ "kind": "saved-data-unreadable" })),
            "{label}"
        );
        assert_eq!(
            disconnect_impl(&state, Some(&tmp.0)),
            ["database_unreadable"],
            "{label}"
        );
        assert!(
            std::fs::read(&path).unwrap() == before,
            "{label}: the file keeps its bytes"
        );
    }
}

// /dev/null never blocks, so a missing check shows as an empty file, not a hang. Mutation: drop
// the regular-file check.
#[cfg(unix)]
#[test]
fn a_legacy_path_that_is_not_a_regular_file_is_not_read() {
    assert!(crate::github::saved_file::read_bounded(Path::new("/dev/null"), 1024).is_err());
}
