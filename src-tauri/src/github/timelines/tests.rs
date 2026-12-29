use super::*;
use crate::github::project::cancel_project_pull;
use crate::github::sign_in::{commit_if_current, disconnect_impl, Session};
use crate::github::test_support::{
    batch_issue, batch_pull, connected_session, event_statuses, expected_read, fetch_project, item,
    json_response_with_header, page2_item, project_answers, project_fixture, queued_http_server,
    read_with, request_body, request_line, reverts_of, review_mut, serve_in_order,
    StagedProjectRead, ANSWER_ORDER, INSTALLATIONS_ANSWER, TOKEN,
};
use crate::github::{start_project_pull, CLOSING_PRS_KEY};
use crate::test_support::json_response;
use std::time::{Duration, SystemTime};

// The query document was observed at the provider boundary. Keep this oracle independent
// of the production constant so an alias, filter or variable regression is visible on wire.
const HISTORY_SINGLE_QUERY: &str = r"query($a:ID!,$a1:Int!){k1:node(id:$a){__typename ... on Issue{id timelineItems(first:1,skip:$a1,itemTypes:[PROJECT_V2_ITEM_STATUS_CHANGED_EVENT,ADDED_TO_PROJECT_V2_EVENT,REMOVED_FROM_PROJECT_V2_EVENT,LABELED_EVENT,UNLABELED_EVENT]){totalCount pageInfo{hasNextPage endCursor} nodes{...Rent18ProjectEvent}}}}rateLimit{cost}}
fragment Rent18ProjectEvent on Node{__typename ... on AddedToProjectV2Event{id createdAt project{id}} ... on RemovedFromProjectV2Event{id createdAt project{id}} ... on ProjectV2ItemStatusChangedEvent{id createdAt previousStatus status wasAutomated project{id}}}";
const HISTORY_PRIVATE_SENTINEL: &str = "private-provider-history-must-not-escape";

fn history_forbidden(path: Value) -> Value {
    json!({ "type": "FORBIDDEN", "path": path, "message": HISTORY_PRIVATE_SENTINEL })
}

fn history_budget(remaining: u64) -> String {
    format!("x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: {remaining}\r\nx-ratelimit-reset: 1758000000")
}

fn history_response(body: &Value, remaining: u64) -> String {
    json_response_with_header(200, &history_budget(remaining), body)
}

fn history_fixture() -> Value {
    let mut fixture = project_fixture();
    fixture["responses"]["identity"]["data"]["rateLimit"]["remaining"] = json!(100);
    let batch = &mut fixture["responses"]["timelineBatch1"];
    batch_issue(batch, "I_foreign")["timelineItems"]["nodes"][2]["project"] =
        json!({ "id": "PVT_other" });
    let own = batch_issue(batch, "I_a")["timelineItems"]["nodes"][1].clone();
    batch_issue(batch, "I_a")["timelineItems"] = json!({
        "totalCount": 6,
        "pageInfo": { "hasNextPage": false, "endCursor": "H_a6" },
        "nodes": [
            { "__typename": "LabeledEvent", "id": "H_label_add", "createdAt": "2026-07-08T09:00:00Z", "label": { "id": "H_label", "name": "blocked" } },
            { "__typename": "AddedToProjectV2Event", "id": "H_hidden_add", "createdAt": "2026-07-09T09:00:00Z", "project": null },
            { "__typename": "ProjectV2ItemStatusChangedEvent", "id": "H_hidden_status", "createdAt": "2026-07-10T09:00:00Z", "previousStatus": "Ready", "status": "Review", "wasAutomated": true, "project": null },
            own,
            { "__typename": "RemovedFromProjectV2Event", "id": "H_hidden_remove", "createdAt": "2026-07-13T09:00:00Z", "project": null },
            { "__typename": "UnlabeledEvent", "id": "H_label_remove", "createdAt": "2026-07-14T09:00:00Z", "label": { "id": "H_label", "name": "blocked" } }
        ]
    });
    let e = batch_issue(batch, "I_e");
    e["timelineItems"]["totalCount"] = json!(3);
    e["timelineItems"]["nodes"].as_array_mut().unwrap().insert(0, json!({
        "__typename": "ProjectV2ItemStatusChangedEvent", "id": "H_other_issue_status",
        "createdAt": "2026-07-11T09:00:00Z", "previousStatus": "Todo", "status": "Done", "wasAutomated": false, "project": null
    }));
    let refusal = history_forbidden(json!(["nodes", 0, "timelineItems", "nodes", 1, "project"]));
    batch["errors"] = json!([refusal, refusal]);
    fixture
}

fn history_single(issue: &str, offset: u64, total: u64, event: Value) -> Value {
    json!({
        "data": { "rateLimit": { "cost": 1 }, "k1": { "__typename": "Issue", "id": issue, "timelineItems": {
            "totalCount": total,
            "pageInfo": { "hasNextPage": offset + 1 < total, "endCursor": format!("H_slot_{offset}") },
            "nodes": [event]
        } } },
        "errors": [history_forbidden(json!(["k1", "timelineItems", "nodes", 0, "project"]))]
    })
}

fn history_replies(fixture: &Value) -> Vec<Value> {
    let mut batch = fixture["responses"]["timelineBatch1"].clone();
    [("I_a", 1, 6), ("I_a", 2, 6), ("I_a", 4, 6), ("I_e", 0, 3)]
        .into_iter()
        .map(|(issue, offset, total)| {
            history_single(
                issue,
                offset as u64,
                total,
                batch_issue(&mut batch, issue)["timelineItems"]["nodes"][offset].clone(),
            )
        })
        .collect()
}

fn history_answers(fixture: &Value, replies: Vec<String>) -> Vec<String> {
    let mut answers = project_answers(fixture, |_, _| {});
    answers[5] = history_response(&fixture["responses"]["timelineBatch1"], 90);
    answers.splice(6..6, replies);
    // A forbidden extra request must be recorded, rather than hidden by server exhaustion.
    answers.push(json_response(200, &json!({ "data": {} })));
    answers
}

fn history_default_answers(fixture: &Value) -> Vec<String> {
    let replies = history_replies(fixture)
        .iter()
        .enumerate()
        .map(|(i, body)| history_response(body, 89 - i as u64))
        .collect();
    history_answers(fixture, replies)
}

fn assert_history_query(raw: &str, issue: &str, offset: u64) {
    assert!(raw.starts_with("POST /graphql HTTP/1.1"));
    assert!(raw
        .to_ascii_lowercase()
        .contains(&format!("authorization: bearer {TOKEN}").to_ascii_lowercase()));
    let body: Value = serde_json::from_str(&request_body(raw)).unwrap();
    assert_eq!(body["query"], HISTORY_SINGLE_QUERY);
    assert_eq!(body["variables"], json!({ "a": issue, "a1": offset }));
}

fn assert_history_refused(read: Result<StagedProjectRead, GithubFailure>) {
    let kind = read
        .err()
        .expect("unattributed or changed evidence must not yield a dataset");
    assert!(
        [
            GithubFailure::BadPage,
            GithubFailure::BadJson,
            GithubFailure::InconsistentInventory,
            GithubFailure::ProjectUnreadable,
            GithubFailure::QueryError
        ]
        .contains(&kind),
        "unexpected refusal: {kind}"
    );
    assert!(!kind.to_string().contains(HISTORY_PRIVATE_SENTINEL));
}

#[tokio::test]
async fn project_history_recovers_collapsed_refusals_with_single_aliased_issue_reads() {
    let fixture = history_fixture();
    let server = queued_http_server(history_default_answers(&fixture));
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("collapsed paths require independent attribution, not refusal or count assignment");
    let a = item(&read, "PVTI_a").issue.as_ref().unwrap();
    assert_eq!(
        event_statuses(item(&read, "PVTI_a")),
        vec![("Review", "Building")]
    );
    assert_eq!(
        serde_json::to_value(&a.status_events).unwrap(),
        json!([{ "createdAt": "2026-07-12T09:00:00Z", "previousStatus": "Review", "status": "Building", "wasAutomated": false }])
    );
    assert!(a.membership_events.is_empty());
    assert_eq!(a.foreign_project_events, 1);
    assert_eq!(
        item(&read, "PVTI_e")
            .issue
            .as_ref()
            .unwrap()
            .foreign_project_events,
        1
    );
    assert_eq!(
        event_statuses(item(&read, "PVTI_e")),
        vec![("", "Ready"), ("Ready", "Shipped")]
    );
    assert_eq!(
        read.foreign_project_events, 4,
        "only Status events count, never hidden membership"
    );
    assert_eq!(
        serde_json::to_value(&a.label_events).unwrap(),
        json!([
            { "id": "H_label_add", "kind": "added", "createdAt": "2026-07-08T09:00:00Z", "labelId": "H_label", "name": "blocked" },
            { "id": "H_label_remove", "kind": "removed", "createdAt": "2026-07-14T09:00:00Z", "labelId": "H_label", "name": "blocked" }
        ])
    );
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 28);
    for (index, issue, offset) in [(6, "I_a", 1), (7, "I_a", 2), (8, "I_a", 4), (9, "I_e", 0)] {
        assert_history_query(&raw[index], issue, offset);
    }

    // One valid refusal beside other unexplained nulls is ambiguous even without duplicates.
    let mut single_error_fixture = fixture.clone();
    single_error_fixture["responses"]["timelineBatch1"]["errors"]
        .as_array_mut()
        .unwrap()
        .truncate(1);
    let server = queued_http_server(history_default_answers(&single_error_fixture));
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("one refusal never assigns the other null events");
    assert_eq!(
        event_statuses(item(&read, "PVTI_a")),
        vec![("Review", "Building")]
    );
    assert_eq!(read.foreign_project_events, 4);
    assert_eq!(server.raw_requests().len(), 28);

    // A formerly null event can resolve to a readable Project, including this Project.
    let mut replies = history_replies(&fixture);
    replies[1]["data"]["k1"]["timelineItems"]["nodes"][0]["project"] =
        json!({ "id": "PVT_kwDOAlpha" });
    replies[1].as_object_mut().unwrap().remove("errors");
    let answers = history_answers(
        &fixture,
        replies
            .iter()
            .enumerate()
            .map(|(i, r)| history_response(r, 89 - i as u64))
            .collect(),
    );
    let server = queued_http_server(answers);
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("readable recovery is retained");
    assert_eq!(
        event_statuses(item(&read, "PVTI_a")),
        vec![("Ready", "Review"), ("Review", "Building")]
    );
    assert_eq!(read.foreign_project_events, 3);
    assert_eq!(server.raw_requests().len(), 28);

    // Unique attribution keeps the ordinary request count, while an unexplained null fails.
    let ordinary = project_fixture();
    let server = queued_http_server(project_answers(&ordinary, |_, _| {}));
    assert_eq!(
        serde_json::to_value(
            fetch_project(&server.base, &connected_session())
                .await
                .0
                .unwrap()
        )
        .unwrap(),
        expected_read(&ordinary)
    );
    assert_eq!(server.raw_requests().len(), 24);
    let server = queued_http_server(project_answers(&ordinary, |key, body| {
        if key == "timelineBatch1" {
            body.as_object_mut().unwrap().remove("errors");
        }
    }));
    assert_history_refused(fetch_project(&server.base, &connected_session()).await.0);
    assert_eq!(server.raw_requests().len(), 6);
}

fn set_project_created_at(fixture: &mut Value, created_at: &str) {
    fixture["responses"]["identity"]["data"]["organization"]["projectV2"]["createdAt"] =
        json!(created_at);
}

fn assert_older_events_kept_as_foreign(read: &StagedProjectRead) {
    assert_eq!(
        event_statuses(item(read, "PVTI_a")),
        vec![("Review", "Building")]
    );
    assert_eq!(read.foreign_project_events, 4);
}

#[tokio::test]
async fn project_history_recovery_never_asks_about_events_older_than_the_project() {
    // The null events sit at 07-09, 07-10 and 07-13 on I_a and 07-11 on I_e. A Project created
    // at 07-11T09:00:00Z cannot be named by the first two, so only I_a offset 4 and I_e offset 0
    // are asked about, the second at the creation second itself.
    let mut fixture = history_fixture();
    set_project_created_at(&mut fixture, "2026-07-11T09:00:00Z");
    let replies = history_replies(&fixture);
    let answers = history_answers(
        &fixture,
        vec![
            history_response(&replies[2], 89),
            history_response(&replies[3], 88),
        ],
    );
    let server = queued_http_server(answers);
    let read = fetch_project(&server.base, &connected_session()).await.0;
    let raw = server.raw_requests();
    assert_history_query(&raw[6], "I_a", 4);
    assert_history_query(&raw[7], "I_e", 0);
    assert_eq!(raw.len(), 26);
    let read =
        read.expect("events before the Project existed are another Project's, not a failure");
    assert_older_events_kept_as_foreign(&read);
    let a = item(&read, "PVTI_a").issue.as_ref().unwrap();
    assert!(a.membership_events.is_empty());
    assert_eq!(a.foreign_project_events, 1);

    // Created after every null event, none is asked about: a page balance of 14 would refuse
    // the four candidates against the reserve.
    let mut fixture = history_fixture();
    set_project_created_at(&mut fixture, "2026-07-13T09:00:01Z");
    let mut answers = history_answers(&fixture, Vec::new());
    answers[5] = history_response(&fixture["responses"]["timelineBatch1"], 14);
    let server = queued_http_server(answers);
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("no event is old enough to name the Project, so none costs a request");
    assert_older_events_kept_as_foreign(&read);
    assert_eq!(server.raw_requests().len(), 24);

    // A candidate time that is no calendar instant refuses the read, though it reads as earlier
    // than the creation time as text.
    let mut fixture = history_fixture();
    set_project_created_at(&mut fixture, "2026-07-11T09:00:00Z");
    batch_issue(&mut fixture["responses"]["timelineBatch1"], "I_a")["timelineItems"]["nodes"][1]
        ["createdAt"] = json!("2026-02-30T09:00:00Z");
    let server = queued_http_server(history_default_answers(&fixture));
    assert_history_refused(fetch_project(&server.base, &connected_session()).await.0);
    assert_eq!(server.raw_requests().len(), 6);
}

#[tokio::test]
async fn project_history_recovery_preserves_paginated_event_and_label_positions() {
    // The fixture has three consumed nodes per page, although the query asks for 100.
    let mut fixture = project_fixture();
    let batch = &mut fixture["responses"]["timelineBatch1"];
    batch_issue(batch, "I_foreign")["timelineItems"]["nodes"][2]["project"] =
        json!({ "id": "PVT_other" });
    for index in [1, 2] {
        batch_issue(batch, "I_reopen")["timelineItems"]["nodes"][index]["project"] = Value::Null;
    }
    let refusal = history_forbidden(json!(["nodes", 4, "timelineItems", "nodes", 1, "project"]));
    batch["errors"] = json!([refusal, refusal]);
    let page = &mut fixture["responses"]["issueTimelinePage2"];
    for index in [1, 2] {
        page["data"]["node"]["timelineItems"]["nodes"][index]["project"] = Value::Null;
    }
    let refusal = history_forbidden(json!(["node", "timelineItems", "nodes", 1, "project"]));
    page["errors"] = json!([refusal, refusal]);
    let page = page.clone();
    let mut replies = Vec::new();
    for (offset, event) in [
        (
            1,
            &fixture["responses"]["timelineBatch1"]["data"]["nodes"][4]["timelineItems"]["nodes"]
                [1],
        ),
        (
            2,
            &fixture["responses"]["timelineBatch1"]["data"]["nodes"][4]["timelineItems"]["nodes"]
                [2],
        ),
        (4, &page["data"]["node"]["timelineItems"]["nodes"][1]),
        (5, &page["data"]["node"]["timelineItems"]["nodes"][2]),
    ] {
        let mut event = event.clone();
        event["project"] = json!({ "id": "PVT_kwDOAlpha" });
        let mut reply = history_single("I_reopen", offset, 6, event);
        reply.as_object_mut().unwrap().remove("errors");
        replies.push(reply);
    }
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[5] = history_response(&fixture["responses"]["timelineBatch1"], 90);
    answers[8] = json_response_with_header(
        200,
        "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 91\r\nx-ratelimit-reset: 1758000002",
        &fixture["responses"]["issueTimelinePage2"],
    );
    answers.splice(
        9..9,
        [
            json_response_with_header(
                200,
                "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 90\r\nx-ratelimit-reset: 1758000002",
                &replies[2],
            ),
            json_response_with_header(
                200,
                "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 89\r\nx-ratelimit-reset: 1758000001",
                &replies[3],
            ),
        ],
    );
    answers.splice(
        6..6,
        [
            history_response(&replies[0], 89),
            history_response(&replies[1], 88),
        ],
    );
    answers.push(json_response(200, &json!({ "data": {} })));
    let server = queued_http_server(answers);
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("short pages retain absolute offsets including labels");
    assert_eq!(
        event_statuses(item(&read, "PVTI_reopen")),
        vec![
            ("Ready", "Building"),
            ("Building", "Shipped"),
            ("Shipped", "Building"),
            ("Building", "Shipped")
        ]
    );
    let labels = &item(&read, "PVTI_reopen")
        .issue
        .as_ref()
        .unwrap()
        .label_events;
    assert_eq!(
        labels
            .iter()
            .map(|e| (e.id.as_str(), e.kind))
            .collect::<Vec<_>>(),
        vec![("LE_1", "added"), ("LE_2", "removed")]
    );
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 28);
    for (index, offset) in [(6, 1), (7, 2), (11, 4), (12, 5)] {
        assert_history_query(&raw[index], "I_reopen", offset);
    }

    // Ninety-eight labels plus add, Status, remove crosses the requested 100-node boundary.
    let mut fixture = project_fixture();
    let mut nodes: Vec<Value> = (0..98).map(|n| json!({ "__typename": "LabeledEvent", "id": format!("H_label_{n}"), "createdAt": "2026-08-09T00:00:00Z", "label": { "id": format!("H_L_{n}"), "name": format!("label {n}") } })).collect();
    nodes.push(json!({ "__typename": "AddedToProjectV2Event", "id": "H_98", "createdAt": "2026-08-10T00:00:00Z", "project": null }));
    nodes.push(json!({ "__typename": "ProjectV2ItemStatusChangedEvent", "id": "H_99", "createdAt": "2026-08-11T00:00:00Z", "previousStatus": "Todo", "status": "Done", "wasAutomated": false, "project": null }));
    let last = json!({ "__typename": "RemovedFromProjectV2Event", "id": "H_100", "createdAt": "2026-08-12T00:00:00Z", "project": null });
    let replies = [
        history_single("I_reopen", 98, 101, nodes[98].clone()),
        history_single("I_reopen", 99, 101, nodes[99].clone()),
        history_single("I_reopen", 100, 101, last.clone()),
    ];
    let batch = &mut fixture["responses"]["timelineBatch1"];
    batch_issue(batch, "I_foreign")["timelineItems"]["nodes"][2]["project"] =
        json!({ "id": "PVT_other" });
    batch_issue(batch, "I_reopen")["timelineItems"] = json!({ "totalCount": 101, "pageInfo": { "hasNextPage": true, "endCursor": "H_100_page" }, "nodes": nodes });
    let refusal = history_forbidden(json!(["nodes", 4, "timelineItems", "nodes", 98, "project"]));
    batch["errors"] = json!([refusal, refusal]);
    let refusal = history_forbidden(json!(["node", "timelineItems", "nodes", 0, "project"]));
    fixture["responses"]["issueTimelinePage2"] = json!({ "data": { "node": { "timelineItems": { "totalCount": 101, "pageInfo": { "hasNextPage": false, "endCursor": "H_last_page" }, "nodes": [last] } } }, "errors": [refusal, refusal] });
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[5] = history_response(&fixture["responses"]["timelineBatch1"], 90);
    answers[8] = history_response(&fixture["responses"]["issueTimelinePage2"], 87);
    answers.insert(9, history_response(&replies[2], 86));
    answers.splice(
        6..6,
        [
            history_response(&replies[0], 89),
            history_response(&replies[1], 88),
        ],
    );
    answers.push(json_response(200, &json!({ "data": {} })));
    let server = queued_http_server(answers);
    let read = fetch_project(&server.base, &connected_session())
        .await
        .0
        .expect("101 all-type events are read completely");
    let issue = item(&read, "PVTI_reopen").issue.as_ref().unwrap();
    assert!(issue.status_events.is_empty() && issue.membership_events.is_empty());
    assert_eq!(issue.foreign_project_events, 1);
    assert_eq!(issue.label_events.len(), 98);
    assert_eq!(issue.label_events[0].id, "H_label_0");
    assert_eq!(issue.label_events[97].id, "H_label_97");
    assert!(issue.label_events.windows(2).all(|pair| pair[0]
        .id
        .trim_start_matches("H_label_")
        .parse::<u64>()
        .unwrap()
        + 1
        == pair[1]
            .id
            .trim_start_matches("H_label_")
            .parse::<u64>()
            .unwrap()));
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 27);
    for (index, offset) in [(6, 98), (7, 99), (11, 100)] {
        assert_history_query(&raw[index], "I_reopen", offset);
    }
}

#[tokio::test]
async fn project_history_recovery_refuses_unattributed_or_changed_evidence() {
    let mut answers = project_answers(&project_fixture(), |key, body| {
        if key == "timelineBatch1" {
            body["data"]["nodes"][0]["timelineItems"]["totalCount"] = json!(2147483648_u64);
            body["data"]["nodes"][0]["timelineItems"]["pageInfo"] =
                json!({ "hasNextPage": true, "endCursor": "H_impossible_total" });
        }
    });
    answers.truncate(6);
    answers.push(json_response(200, &json!({ "data": {} })));
    let server = queued_http_server(answers);
    assert_eq!(
        fetch_project(&server.base, &connected_session())
            .await
            .0
            .err(),
        Some(GithubFailure::BadPage)
    );
    assert_eq!(
        server.raw_requests().len(),
        6,
        "an impossible Int total is refused before continuation"
    );

    let mut remedy_outcomes = Vec::new();
    for case in [
        "ancestor-data-null",
        "ancestor-batch-null",
        "ancestor-continuation-null",
    ] {
        let answers = project_answers(&project_fixture(), |key, body| {
            if key == "timelineBatch1" && case != "ancestor-continuation-null" {
                if case == "ancestor-data-null" {
                    body["data"] = Value::Null;
                } else {
                    body["data"]["nodes"][0] = Value::Null;
                }
                body["errors"] = json!([history_forbidden(json!(["nodes", 0]))]);
            }
            if key == "issueTimelinePage2" && case == "ancestor-continuation-null" {
                body["data"] = json!({ "node": null });
                body["errors"] = json!([history_forbidden(json!(["node"]))]);
            }
        });
        let server = queued_http_server(answers);
        remedy_outcomes.push((
            case,
            fetch_project(&server.base, &connected_session())
                .await
                .0
                .err(),
            server.raw_requests().len(),
        ));
    }

    let fixture = history_fixture();
    for case in [
        "wrong-issue",
        "wrong-type",
        "missing-node",
        "extra-node",
        "changed-id",
        "changed-type",
        "changed-created",
        "changed-total",
        "invalid-singleton-total",
        "missing-cursor",
        "wrong-next",
        "wrong-alias",
        "wrong-path",
        "multiple-errors",
        "stray-error",
        "wrong-kind",
        "no-refusal",
        "absent-project",
        "readable-with-error",
        "changed-previous",
        "changed-status",
        "changed-automated",
        "singleton-issue-refused",
        "singleton-timeline-refused",
    ] {
        let mut replies = history_replies(&fixture);
        let slot = usize::from(
            case.starts_with("changed-previous")
                || case == "changed-status"
                || case == "changed-automated",
        );
        let reply = &mut replies[slot];
        match case {
            "wrong-issue" => reply["data"]["k1"]["id"] = json!("I_e"),
            "wrong-type" => reply["data"]["k1"]["__typename"] = json!("PullRequest"),
            "missing-node" => reply["data"]["k1"]["timelineItems"]["nodes"] = json!([]),
            "extra-node" => {
                let event = reply["data"]["k1"]["timelineItems"]["nodes"][0].clone();
                reply["data"]["k1"]["timelineItems"]["nodes"]
                    .as_array_mut()
                    .unwrap()
                    .push(event);
            }
            "changed-id" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["id"] = json!("H_hidden_remove")
            }
            "changed-type" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["__typename"] =
                    json!("RemovedFromProjectV2Event")
            }
            "changed-created" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["createdAt"] =
                    json!("2026-07-10T10:00:00Z")
            }
            "changed-total" => reply["data"]["k1"]["timelineItems"]["totalCount"] = json!(7),
            "invalid-singleton-total" => {
                reply["data"]["k1"]["timelineItems"]["totalCount"] = json!(2147483648_u64)
            }
            "missing-cursor" => {
                reply["data"]["k1"]["timelineItems"]["pageInfo"]["endCursor"] = Value::Null
            }
            "wrong-next" => {
                reply["data"]["k1"]["timelineItems"]["pageInfo"]["hasNextPage"] = json!(false)
            }
            "wrong-alias" => {
                let k1 = reply["data"].as_object_mut().unwrap().remove("k1").unwrap();
                reply["data"]["node"] = k1;
            }
            "wrong-path" => {
                reply["errors"][0]["path"] = json!(["node", "timelineItems", "nodes", 0, "project"])
            }
            "multiple-errors" => {
                let e = reply["errors"][0].clone();
                reply["errors"].as_array_mut().unwrap().push(e);
            }
            "stray-error" => reply["errors"].as_array_mut().unwrap().push(
                json!({ "type": "SERVICE_UNAVAILABLE", "message": HISTORY_PRIVATE_SENTINEL }),
            ),
            "wrong-kind" => reply["errors"][0]["type"] = json!("NOT_FOUND"),
            "no-refusal" => {
                reply.as_object_mut().unwrap().remove("errors");
            }
            "absent-project" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]
                    .as_object_mut()
                    .unwrap()
                    .remove("project");
            }
            "readable-with-error" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["project"] =
                    json!({ "id": "PVT_other" })
            }
            "changed-previous" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["previousStatus"] =
                    json!("Changed")
            }
            "changed-status" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["status"] = json!("Changed")
            }
            "changed-automated" => {
                reply["data"]["k1"]["timelineItems"]["nodes"][0]["wasAutomated"] = json!(false)
            }
            "singleton-issue-refused" => {
                reply["data"]["k1"] = Value::Null;
                reply["errors"] = json!([history_forbidden(json!(["k1"]))]);
            }
            "singleton-timeline-refused" => {
                reply["data"]["k1"]["timelineItems"] = Value::Null;
                reply["errors"] = json!([history_forbidden(json!(["k1", "timelineItems"]))]);
            }
            _ => unreachable!(),
        }
        let answers = history_answers(
            &fixture,
            replies
                .iter()
                .enumerate()
                .map(|(i, r)| history_response(r, 89 - i as u64))
                .collect(),
        );
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session()).await.0;
        if case == "changed-total"
            || case == "invalid-singleton-total"
            || case == "singleton-issue-refused"
            || case == "singleton-timeline-refused"
        {
            remedy_outcomes.push((case, read.err(), server.raw_requests().len()));
        } else {
            assert_history_refused(read);
        }
        assert_eq!(
            server.raw_requests().len(),
            7 + slot,
            "{case}: no later recovery or ordinary request"
        );
    }
    for case in [
        "missing-issue",
        "extra-issue",
        "reordered-issues",
        "wrong-issue-type",
        "duplicate-event",
        "absent-project",
        "readable-path",
        "wrong-path",
        "wrong-kind",
        "stray-error",
        "no-errors",
        "empty-nonterminal",
        "exceeds-total",
    ] {
        let mut fixture = history_fixture();
        let batch = &mut fixture["responses"]["timelineBatch1"];
        match case {
            "missing-issue" => {
                batch["data"]["nodes"].as_array_mut().unwrap().pop();
            }
            "extra-issue" => {
                let issue = batch["data"]["nodes"][0].clone();
                batch["data"]["nodes"].as_array_mut().unwrap().push(issue);
            }
            "reordered-issues" => batch["data"]["nodes"].as_array_mut().unwrap().swap(0, 1),
            "wrong-issue-type" => batch["data"]["nodes"][0]["__typename"] = json!("PullRequest"),
            "duplicate-event" => {
                batch["data"]["nodes"][0]["timelineItems"]["nodes"][4]["id"] = json!("H_hidden_add")
            }
            "absent-project" => {
                batch["data"]["nodes"][0]["timelineItems"]["nodes"][1]
                    .as_object_mut()
                    .unwrap()
                    .remove("project");
            }
            "readable-path" => {
                batch["data"]["nodes"][0]["timelineItems"]["nodes"][1]["project"] =
                    json!({ "id": "PVT_other" })
            }
            "wrong-path" => {
                batch["errors"][0]["path"] =
                    json!(["nodes", 0, "timelineItems", "nodes", 99, "project"])
            }
            "wrong-kind" => batch["errors"][0]["type"] = json!("NOT_FOUND"),
            "stray-error" => batch["errors"]
                .as_array_mut()
                .unwrap()
                .push(json!({ "type": "SERVICE_UNAVAILABLE" })),
            "no-errors" => {
                batch.as_object_mut().unwrap().remove("errors");
            }
            "empty-nonterminal" => {
                batch["data"]["nodes"][0]["timelineItems"] = json!({ "totalCount": 6, "pageInfo": { "hasNextPage": true, "endCursor": "H_empty" }, "nodes": [] })
            }
            "exceeds-total" => batch["data"]["nodes"][0]["timelineItems"]["totalCount"] = json!(5),
            _ => unreachable!(),
        }
        let server = queued_http_server(history_default_answers(&fixture));
        assert_history_refused(fetch_project(&server.base, &connected_session()).await.0);
        assert_eq!(
            server.raw_requests().len(),
            6,
            "{case}: malformed batches never trigger attribution"
        );
    }
    assert_eq!(
        remedy_outcomes,
        vec![
            (
                "ancestor-data-null",
                Some(GithubFailure::ProjectUnreadable),
                6
            ),
            (
                "ancestor-batch-null",
                Some(GithubFailure::ProjectUnreadable),
                6
            ),
            (
                "ancestor-continuation-null",
                Some(GithubFailure::ProjectUnreadable),
                9
            ),
            (
                "changed-total",
                Some(GithubFailure::InconsistentInventory),
                7
            ),
            ("invalid-singleton-total", Some(GithubFailure::BadPage), 7),
            (
                "singleton-issue-refused",
                Some(GithubFailure::ProjectUnreadable),
                7
            ),
            (
                "singleton-timeline-refused",
                Some(GithubFailure::ProjectUnreadable),
                7
            ),
        ]
    );
    let mut project_id_outcomes = Vec::new();
    for (case, project_id) in [("empty", ""), ("whitespace", " \t\n ")] {
        let fixture = history_fixture();
        let mut replies = history_replies(&fixture);
        replies[0]["data"]["k1"]["timelineItems"]["nodes"][0]["project"]["id"] = json!(project_id);
        replies[0].as_object_mut().unwrap().remove("errors");
        let answers = history_answers(
            &fixture,
            replies
                .iter()
                .enumerate()
                .map(|(i, reply)| history_response(reply, 89 - i as u64))
                .collect(),
        );
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session()).await.0;
        project_id_outcomes.push((case, read.err(), server.raw_requests().len()));
    }
    assert_eq!(
        project_id_outcomes,
        vec![
            ("empty", Some(GithubFailure::BadPage), 7),
            ("whitespace", Some(GithubFailure::BadPage), 7),
        ]
    );
}

#[tokio::test]
async fn project_history_recovery_charges_reported_cost() {
    let mut outcomes = Vec::new();
    let mut retained_history = None;
    for case in [
        "reported-seven",
        "over-allowance",
        "missing-cost",
        "zero-cost",
        "string-cost",
        "out-of-Int-range",
        "whole-data-null-access",
    ] {
        let fixture = history_fixture();
        let mut replies = history_replies(&fixture);
        for reply in &mut replies {
            reply["data"]["rateLimit"]["cost"] = json!(7);
        }
        match case {
            "over-allowance" => replies[0]["data"]["rateLimit"]["cost"] = json!(90),
            "missing-cost" => {
                replies[0]["data"]
                    .as_object_mut()
                    .unwrap()
                    .remove("rateLimit");
            }
            "zero-cost" => replies[0]["data"]["rateLimit"]["cost"] = json!(0),
            "string-cost" => replies[0]["data"]["rateLimit"]["cost"] = json!("7"),
            "out-of-Int-range" => replies[0]["data"]["rateLimit"]["cost"] = json!(2147483648_u64),
            "whole-data-null-access" => {
                replies[0] = json!({ "data": null, "errors": [{ "type": "FORBIDDEN" }] })
            }
            "reported-seven" => {}
            _ => unreachable!(),
        }
        let singleton_budgets = if case == "whole-data-null-access" {
            [
                (89, 1758000000),
                (88, 1758000000),
                (87, 1758000000),
                (86, 1758000000),
            ]
        } else {
            [
                (4000, 1758000000),
                (4900, 1758000001),
                (4000, 1758000000),
                (4900, 1758000002),
            ]
        };
        let mut answers = history_answers(&fixture, replies.iter().zip(singleton_budgets).map(|(reply, (remaining, reset))| {
            json_response_with_header(200, &format!("x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: {remaining}\r\nx-ratelimit-reset: {reset}"), reply)
        }).collect());
        answers[5] = history_response(
            &fixture["responses"]["timelineBatch1"],
            if case == "whole-data-null-access" {
                90
            } else {
                4900
            },
        );
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session()).await.0;
        if case == "reported-seven" {
            retained_history = read.as_ref().ok().map(|read| {
                let issue = item(read, "PVTI_a").issue.as_ref().unwrap();
                json!({ "items": read.items.len(), "ownStatuses": event_statuses(item(read, "PVTI_a")), "labelEvents": issue.label_events, "foreignStatusCount": read.foreign_project_events })
            });
        }
        let requests = server.raw_requests();
        let query_matches = requests
            .get(6)
            .and_then(|request| serde_json::from_str::<Value>(&request_body(request)).ok())
            .is_some_and(|body| {
                body["query"] == HISTORY_SINGLE_QUERY
                    && body["variables"] == json!({ "a": "I_a", "a1": 1 })
            });
        outcomes.push((case, read.err(), requests.len(), query_matches));
    }
    assert_eq!(
        outcomes,
        vec![
            ("reported-seven", None, 28, true),
            (
                "over-allowance",
                Some(GithubFailure::ProjectReadBudget {
                    reset: Some(1758000000)
                }),
                7,
                true
            ),
            ("missing-cost", Some(GithubFailure::BadPage), 7, true),
            ("zero-cost", Some(GithubFailure::BadPage), 7, true),
            ("string-cost", Some(GithubFailure::BadPage), 7, true),
            ("out-of-Int-range", Some(GithubFailure::BadPage), 7, true),
            (
                "whole-data-null-access",
                Some(GithubFailure::ProjectUnreadable),
                7,
                true
            ),
        ]
    );
    assert_eq!(
        retained_history,
        Some(json!({
            "items": 20,
            "ownStatuses": [["Review", "Building"]],
            "labelEvents": [
                { "id": "H_label_add", "kind": "added", "createdAt": "2026-07-08T09:00:00Z", "labelId": "H_label", "name": "blocked" },
                { "id": "H_label_remove", "kind": "removed", "createdAt": "2026-07-14T09:00:00Z", "labelId": "H_label", "name": "blocked" }
            ],
            "foreignStatusCount": 4
        }))
    );
}

#[tokio::test]
async fn project_history_recovery_enforces_request_and_point_allowances() {
    // Twenty items reserve eleven points, and the later merged batch reserves one more.
    // These reported costs include a three-point first response, independently of balances.
    for (initial, page_remaining, balances, costs, expected_requests, succeeds) in [
        (30, 30, vec![27, 26, 25, 24], [3, 1, 1, 1], 28, true),
        (14, 90, vec![89, 88, 87, 86], [1, 1, 1, 1], 6, false),
        (100, 14, vec![13, 12, 11, 10], [1, 1, 1, 1], 6, false),
        (20, 20, vec![10, 9, 8, 7], [1, 1, 1, 1], 7, false),
        (15, 15, vec![11, 10, 9, 8], [4, 1, 1, 1], 7, false),
        (15, 15, vec![15, 15, 15, 15], [1, 1, 1, 1], 13, false),
    ] {
        let mut fixture = history_fixture();
        fixture["responses"]["identity"]["data"]["rateLimit"]["remaining"] = json!(initial);
        let mut replies = history_replies(&fixture);
        for (reply, cost) in replies.iter_mut().zip(costs) {
            reply["data"]["rateLimit"]["cost"] = json!(cost);
        }
        let mut answers = history_answers(
            &fixture,
            replies
                .iter()
                .zip(balances)
                .map(|(r, remaining)| history_response(r, remaining))
                .collect(),
        );
        answers[5] = history_response(&fixture["responses"]["timelineBatch1"], page_remaining);
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session()).await.0;
        if succeeds {
            assert!(
                read.is_ok(),
                "an admitted recovery with larger reported cost still loads: {:?}",
                read.err()
            );
        } else {
            assert_eq!(
                read.err(),
                Some(GithubFailure::ProjectReadBudget {
                    reset: Some(1758000000)
                })
            );
        }
        assert_eq!(
            server.raw_requests().len(),
            expected_requests,
            "initial={initial} remaining={page_remaining}"
        );
    }
    let mut fixture = history_fixture();
    fixture["responses"]["identity"]["data"]["rateLimit"]["remaining"] = json!(15);
    let mut replies = history_replies(&fixture);
    replies[0]["data"]["rateLimit"]["cost"] = json!(4);
    let mut answers = history_answers(
        &fixture,
        replies
            .iter()
            .zip([86, 85, 84, 83])
            .map(|(reply, remaining)| history_response(reply, remaining))
            .collect(),
    );
    answers[5] = history_response(&fixture["responses"]["timelineBatch1"], 90);
    let server = queued_http_server(answers);
    let read = fetch_project(&server.base, &connected_session()).await.0;
    assert_eq!(
        read.err(),
        Some(GithubFailure::ProjectReadBudget {
            reset: Some(1758000000)
        })
    );
    let requests = server.raw_requests();
    assert_eq!(requests.len(), 7);
    assert_history_query(&requests[6], "I_a", 1);

    // Reuse the later issue's reference so the whole inventory has 120 unique merged pulls.
    let mut fixture = history_fixture();
    let template = fixture["responses"]["itemsPage2"]["data"]["organization"]["projectV2"]["items"]
        ["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["content"]["id"] == "I_renamed")
        .unwrap()["content"][CLOSING_PRS_KEY]["nodes"][0]
        .clone();
    let mut rewritten = 0;
    for key in ["itemsPage1", "itemsPage2"] {
        for node in fixture["responses"][key]["data"]["organization"]["projectV2"]["items"]["nodes"]
            .as_array_mut()
            .unwrap()
        {
            let content = &mut node["content"];
            if str_field(content, "__typename") != Some("Issue") || rewritten == 12 {
                continue;
            }
            let pulls: Vec<_> = (0..10)
                .map(|offset| {
                    let mut pull = template.clone();
                    let number = 110 + rewritten * 10 + offset;
                    pull["id"] = json!(format!("PR_{number}"));
                    pull["number"] = json!(number);
                    pull
                })
                .collect();
            content[CLOSING_PRS_KEY] = json!({ "totalCount": 10, "nodes": pulls });
            rewritten += 1;
        }
    }
    assert_eq!(rewritten, 12);
    let replies = history_replies(&fixture);
    for (last_balance, expected_error, expected_requests) in [
        (
            11,
            GithubFailure::ProjectReadBudget {
                reset: Some(1758000000),
            },
            13,
        ),
        (12, GithubFailure::BadPage, 14),
    ] {
        let mut answers = history_answers(
            &fixture,
            replies
                .iter()
                .zip([14, 13, 12, last_balance])
                .map(|(reply, remaining)| history_response(reply, remaining))
                .collect(),
        );
        if last_balance == 12 {
            answers[13] = json_response(200, &json!({ "data": {} }));
        }
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session()).await.0;
        assert_eq!(read.err(), Some(expected_error));
        assert_eq!(
            server.raw_requests().len(),
            expected_requests,
            "latest reserve at {last_balance} distinguishes refusal from merged lookup admission"
        );
    }

    let mut variation_outcomes = Vec::new();
    for (case, initial, page_remaining, singleton_budgets) in [
        (
            "reset-varies",
            100,
            90,
            [
                (89, 1758000001),
                (88, 1758000000),
                (87, 1758000000),
                (86, 1758000000),
            ],
        ),
        (
            "remaining-rises",
            100,
            90,
            [
                (91, 1758000000),
                (88, 1758000000),
                (87, 1758000000),
                (86, 1758000000),
            ],
        ),
        (
            "rise-does-not-refill",
            15,
            90,
            [
                (91, 1758000001),
                (92, 1758000002),
                (93, 1758000003),
                (94, 1758000004),
            ],
        ),
        (
            "header-drop-does-not-charge",
            18,
            90,
            [
                (92, 1758000001),
                (88, 1758000002),
                (87, 1758000003),
                (86, 1758000004),
            ],
        ),
        (
            "latest-low-reserve",
            100,
            15,
            [
                (10, 1758000001),
                (88, 1758000000),
                (87, 1758000000),
                (86, 1758000000),
            ],
        ),
        (
            "latest-zero-reserve",
            100,
            15,
            [
                (0, 1758000001),
                (88, 1758000000),
                (87, 1758000000),
                (86, 1758000000),
            ],
        ),
    ] {
        let mut fixture = history_fixture();
        fixture["responses"]["identity"]["data"]["rateLimit"]["remaining"] = json!(initial);
        let replies = history_replies(&fixture);
        let mut answers = history_answers(
            &fixture,
            replies.iter().zip(singleton_budgets).map(|(reply, (remaining, reset))| {
                json_response_with_header(200, &format!("x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: {remaining}\r\nx-ratelimit-reset: {reset}"), reply)
            }).collect(),
        );
        answers[5] = history_response(&fixture["responses"]["timelineBatch1"], page_remaining);
        let server = queued_http_server(answers);
        let read = fetch_project(&server.base, &connected_session()).await.0;
        variation_outcomes.push((case, read.err(), server.raw_requests().len()));
    }

    for (at, header) in [
        (5, ""),
        (5, "x-ratelimit-resource: core\r\nx-ratelimit-remaining: 90\r\nx-ratelimit-reset: 1758000000"),
        (5, "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 90\r\nx-ratelimit-remaining: 91\r\nx-ratelimit-reset: 1758000000"),
        (5, "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: nope\r\nx-ratelimit-reset: 1758000000"),
        (6, ""),
        (6, "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 89"),
    ] {
        let fixture = history_fixture();
        let mut answers = history_default_answers(&fixture);
        let body = if at == 5 { fixture["responses"]["timelineBatch1"].clone() } else { history_replies(&fixture)[0].clone() };
        answers[at] = if header.is_empty() {
            json_response(200, &body)
        } else {
            json_response_with_header(200, header, &body)
        };
        let server = queued_http_server(answers);
        assert_eq!(fetch_project(&server.base, &connected_session()).await.0.err(), Some(GithubFailure::BadPage), "header {header}");
        assert_eq!(server.raw_requests().len(), at + 1);
    }
    assert_eq!(
        variation_outcomes,
        vec![
            ("reset-varies", None, 28),
            ("remaining-rises", None, 28),
            (
                "rise-does-not-refill",
                Some(GithubFailure::ProjectReadBudget {
                    reset: Some(1758000004)
                }),
                13
            ),
            ("header-drop-does-not-charge", None, 28),
            (
                "latest-low-reserve",
                Some(GithubFailure::ProjectReadBudget {
                    reset: Some(1758000001)
                }),
                7
            ),
            (
                "latest-zero-reserve",
                Some(GithubFailure::ProjectReadBudget {
                    reset: Some(1758000001)
                }),
                7
            ),
        ]
    );
}

#[tokio::test]
async fn project_history_recovery_stops_at_transport_and_rate_failures() {
    let fixture = history_fixture();
    let mut outcomes = Vec::new();
    let mut expected = Vec::new();
    for (answer, kind) in [
        (
            json_response_with_header(200, "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 89\r\nx-ratelimit-reset: 1758000000\r\nretry-after: 30", &json!({ "data": null, "errors": [{ "type": "RATE_LIMITED", "message": HISTORY_PRIVATE_SENTINEL }] })),
            GithubFailure::RateLimited { reset: None, retry: Some(30) },
        ),
        (
            json_response_with_header(200, "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 89\r\nx-ratelimit-reset: 1758000000", &json!({ "data": null, "errors": [{ "type": "RATE_LIMITED", "message": HISTORY_PRIVATE_SENTINEL }] })),
            GithubFailure::RateLimited { reset: None, retry: None },
        ),
        (
            json_response_with_header(200, "x-ratelimit-resource: graphql\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758000000\r\nretry-after: 30", &json!({ "data": null, "errors": [{ "type": "RATE_LIMITED", "message": HISTORY_PRIVATE_SENTINEL }] })),
            GithubFailure::RateLimited { reset: Some(1758000000), retry: None },
        ),
        (
            json_response_with_header(
                200,
                "retry-after: 60",
                &json!({ "data": null, "errors": [{ "type": "RATE_LIMITED", "message": HISTORY_PRIVATE_SENTINEL }] }),
            ),
            GithubFailure::RateLimited { reset: None, retry: Some(60) },
        ),
        (
            json_response_with_header(
                403,
                "retry-after: 60",
                &json!({ "message": HISTORY_PRIVATE_SENTINEL }),
            ),
            GithubFailure::RateLimited { reset: None, retry: Some(60) },
        ),
        (
            json_response(500, &json!({ "message": HISTORY_PRIVATE_SENTINEL })),
            GithubFailure::HttpStatus { status: 500 },
        ),
        (
            json_response(
                403,
                &json!({ "message": format!("secondary rate limit {HISTORY_PRIVATE_SENTINEL}") }),
            ),
            GithubFailure::Forbidden,
        ),
        (
            json_response(
                200,
                &json!({ "data": null, "errors": [{ "type": "SERVICE_UNAVAILABLE", "message": format!("secondary rate limit {HISTORY_PRIVATE_SENTINEL}") }] }),
            ),
            GithubFailure::QueryError,
        ),
        (
            "HTTP/1.1 200 OK\r\ncontent-length: 99\r\nconnection: close\r\n\r\n{broken".into(),
            GithubFailure::NetworkError,
        ),
    ] {
        let mut answers = history_default_answers(&fixture);
        answers[6] = answer;
        let server = queued_http_server(answers);
        outcomes.push((
            kind,
            fetch_project(&server.base, &connected_session())
                .await
                .0
                .err(),
            server.raw_requests().len(),
        ));
        expected.push((kind, Some(kind), 7));
    }
    assert_eq!(
        outcomes, expected,
        "terminal classifications and request bounds remain ordinary"
    );
}

#[tokio::test]
async fn project_history_recovery_cannot_outlive_cancel_or_credentials() {
    let fixture = history_fixture();
    for action in [
        "cancel",
        "supersede",
        "credential",
        "disconnect",
        "revoked",
        "stale-revoked",
    ] {
        let mut answers = history_default_answers(&fixture);
        if action == "revoked" || action == "stale-revoked" {
            answers[6] = json_response(401, &json!({ "message": HISTORY_PRIVATE_SENTINEL }));
        }
        let server = serve_in_order(answers, Some(6));
        let state = connected_session();
        let mut pull = Box::pin(fetch_project(&server.base, &state));
        tokio::select! {
            outcome = &mut pull => panic!("recovery must reach its held request before {action}: {:?}", outcome.0.err()),
            _ = server.wait_received() => {}
        }
        match action {
            "cancel" => cancel_project_pull(&state),
            "supersede" => {
                start_project_pull(&state);
            }
            "credential" | "stale-revoked" => {
                let mut cell = lock_field(&state.cell);
                let epoch = cell.epoch;
                commit_if_current(
                    &mut cell,
                    epoch,
                    Session {
                        token: "new-history-credential".into(),
                        login: "hubot".into(),
                        user_id: None,
                        expires_at: SystemTime::now() + Duration::from_secs(3600),
                        refresh: String::new(),
                    },
                )
                .unwrap();
            }
            "disconnect" => {
                disconnect_impl(&state, None);
            }
            "revoked" => {}
            _ => unreachable!(),
        }
        server.release();
        let expected = match action {
            "cancel" | "disconnect" => GithubFailure::Cancelled,
            "revoked" => GithubFailure::AuthRevoked,
            _ => GithubFailure::Superseded,
        };
        assert_eq!(pull.await.0.err(), Some(expected));
        assert_eq!(
            server.raw_requests().len(),
            7,
            "{action}: no later candidate or dataset"
        );
        let cell = lock_field(&state.cell);
        if ["disconnect", "revoked"].contains(&action) {
            assert!(cell.current.is_none());
        }
        if ["credential", "stale-revoked"].contains(&action) {
            assert_eq!(cell.current.as_ref().unwrap().login, "hubot");
        }
    }
}

#[tokio::test]
async fn a_timeline_that_runs_past_one_page_is_walked_to_its_end() {
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    assert_eq!(
        event_statuses(item(&read, "PVTI_reopen")),
        vec![
            ("Ready", "Building"),
            ("Building", "Shipped"),
            ("Shipped", "Building"),
            ("Building", "Shipped"),
        ]
    );
    let short = read_with(|key, body| {
        if key == "issueTimelinePage2" {
            body["data"]["node"]["timelineItems"]["nodes"]
                .as_array_mut()
                .unwrap()
                .pop();
        }
    })
    .await;
    assert_eq!(
        short.err(),
        Some(GithubFailure::InconsistentInventory),
        "a timeline shorter than its own total is a failed read"
    );
}

// GitHub shortens the timeline it nests under a Project's items, its total shrunk to match,
// so nothing on the items page can tell the short answer from a whole one. PVTI_e's issue
// carries such a stand-in on the fixture's items page: its first move alone.
#[tokio::test]
async fn a_timeline_is_read_from_the_issue_never_from_the_items_list() {
    let fixture = project_fixture();
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        expected_read(&fixture)
    );
    assert_eq!(
        item(&read, "PVTI_e")
            .issue
            .as_ref()
            .unwrap()
            .status_events
            .len(),
        2,
        "both of I_e's moves, from the issue's own timeline"
    );
}

#[tokio::test]
async fn a_timeline_batch_that_is_short_null_or_out_of_order_stops_the_load() {
    type BatchEdit = fn(&mut Vec<Value>);
    let cases: Vec<(&str, BatchEdit)> = vec![
        ("an answer one issue short", |nodes| {
            nodes.pop();
        }),
        ("an answer one issue long", |nodes| {
            let first = nodes[0].clone();
            nodes.push(first);
        }),
        ("a null issue", |nodes| nodes[0] = Value::Null),
        ("a pull request where an issue was asked for", |nodes| {
            nodes[0]["__typename"] = json!("PullRequest");
        }),
        ("two issues out of order", |nodes| nodes.swap(0, 1)),
    ];
    let fixture = project_fixture();
    for (what, f) in cases {
        let server = queued_http_server(project_answers(&fixture, |key, body| {
            if key == "timelineBatch1" {
                f(body["data"]["nodes"].as_array_mut().unwrap());
            }
        }));
        let (read, _) = fetch_project(&server.base, &connected_session()).await;
        assert_eq!(read.err(), Some(GithubFailure::BadPage), "{what}");
        assert_eq!(
            server.raw_requests().len(),
            6,
            "{what}: the load stops at the batch and asks for nothing more"
        );
    }
}

#[test]
fn quality_review_line_obeys_authority() {
    let valid = "Review: tier=sign-off rounds=7 raised=16 fixed=13 dismissed=2 deferred=1 greptile_rounds=2 greptile_raised=1 greptile_true=1";
    assert_eq!(
        parse_review_line(valid),
        ReviewEvidence::Recorded { rounds: 7 }
    );
    assert_eq!(
        parse_review_line(&format!(
            "<!--\n{valid}\n-->\n~~~md\n{valid}\n~~~\n{valid}\r\n"
        )),
        ReviewEvidence::Recorded { rounds: 7 }
    );
    assert_eq!(
        parse_review_line("A pre-review pull request without a line"),
        ReviewEvidence::Missing
    );
    for malformed in [
        "Review: tier=sign-off rounds=0 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0",
        "Review: tier=sign-off rounds=01 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0",
        "Review: tier=sign-off rounds=-1 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0",
        "Review: tier=sign-off rounds=9007199254740992 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0",
        "Review: rounds=1 tier=code raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0",
        "Review: tier=code rounds=1 raised=2 fixed=1 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0 greptile_true=0",
        "Review: tier=code rounds=1 raised=1 fixed=1 dismissed=0 deferred=0 greptile_rounds=2 greptile_raised=0 greptile_true=0",
        "Review: tier=code rounds=1 raised=1 fixed=1 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=1 greptile_true=1",
        "Review: tier=code rounds=1 raised=1 fixed=1 dismissed=0 deferred=0 greptile_rounds=1 greptile_raised=1 greptile_true=0",
    ] {
        assert_eq!(parse_review_line(malformed), ReviewEvidence::Invalid, "{malformed}");
    }
    for (line, rounds) in [("Review: rounds=0", 0), ("Review: rounds=3", 3)] {
        assert_eq!(
            parse_review_line(line),
            ReviewEvidence::Line { rounds },
            "{line}"
        );
    }
    for malformed in [
        "Review: rounds=03",
        "Review: rounds=-1",
        "Review: rounds=1 extra=2",
        "Review:rounds=1",
        "Review: rounds=9007199254740992",
        "Review: rounds=",
        "Review: raised=1",
    ] {
        assert_eq!(
            parse_review_line(malformed),
            ReviewEvidence::Invalid,
            "{malformed}"
        );
    }
    assert_eq!(
        parse_review_line("Review: rounds=1\nReview: rounds=2"),
        ReviewEvidence::Invalid,
        "two open lines are two lines"
    );
    assert_eq!(
        parse_review_line(&format!("Review: rounds=1\n{valid}")),
        ReviewEvidence::Invalid,
        "an open line and a nine-field line are two lines"
    );
    assert_eq!(
        parse_review_line("```\nReview: rounds=3\n```\n<!--\nReview: rounds=3\n-->"),
        ReviewEvidence::Missing,
        "an open line inside a fence or a comment is not read"
    );
    assert_eq!(
        parse_review_line(&format!("{valid}\n{valid}")),
        ReviewEvidence::Invalid
    );
    assert_eq!(
        parse_review_line(&format!("Review: malformed\n{valid}")),
        ReviewEvidence::Recorded { rounds: 7 }
    );
    assert_eq!(
        parse_review_line(&format!("<!-- note -->{valid}")),
        ReviewEvidence::Invalid,
        "an inline comment before Review makes the raw line malformed"
    );
    assert_eq!(
        parse_review_line(&format!("{valid} <!-- note -->")),
        ReviewEvidence::Invalid,
        "an inline comment after Review makes the raw line malformed"
    );
    assert_eq!(
        parse_review_line(&format!("<!--\nnote\n-->\nReview: malformed\n{valid}")),
        ReviewEvidence::Recorded { rounds: 7 },
        "a standalone valid line survives an earlier comment and malformed candidate"
    );
    assert_eq!(
        parse_review_line(&format!("```\n{valid}\n```")),
        ReviewEvidence::Missing
    );
    assert_eq!(
        parse_review_line(&format!("```text\n```still-code\n{valid}\n```")),
        ReviewEvidence::Missing,
        "a marker prefix with trailing text leaves the code fence open"
    );
    assert_eq!(
        parse_review_line(&format!("```text\n```\u{00A0}\n{valid}\n```")),
        ReviewEvidence::Missing,
        "a nonbreaking space cannot close a code fence"
    );
    assert_eq!(
        parse_review_line(&format!("```text\n``` \t\n{valid}")),
        ReviewEvidence::Recorded { rounds: 7 },
        "ASCII spaces and tabs can follow a closing fence"
    );
    assert_eq!(
        parse_review_line(&format!("    ```text\n{valid}")),
        ReviewEvidence::Recorded { rounds: 7 },
        "four-space-indented markers cannot open a code fence"
    );
    assert_eq!(
        parse_review_line(&format!("```text\n    ```\n{valid}\n```")),
        ReviewEvidence::Missing,
        "four-space-indented markers cannot close a code fence"
    );
    assert_eq!(
        parse_review_line(&format!("```\n<!--\n```\n{valid}")),
        ReviewEvidence::Recorded { rounds: 7 },
        "comment delimiters inside a fence cannot hide a later review line"
    );
}

#[test]
fn quality_six_field_review_line_reads_like_nine_field() {
    // Oracle: the base review-line form.
    for (line, rounds) in [
        (
            "Review: tier=document rounds=1 raised=0 fixed=0 dismissed=0 deferred=0",
            1,
        ),
        (
            "Review: tier=code rounds=4 raised=10 fixed=8 dismissed=0 deferred=2",
            4,
        ),
        (
            "Review: tier=sign-off rounds=7 raised=16 fixed=13 dismissed=2 deferred=1",
            7,
        ),
    ] {
        assert_eq!(
            parse_review_line(line),
            ReviewEvidence::Recorded { rounds },
            "{line}"
        );
    }
    for malformed in [
        "Review: tier=code rounds=0 raised=0 fixed=0 dismissed=0 deferred=0",
        "Review: tier=code rounds=1 raised=2 fixed=1 dismissed=0 deferred=0",
        "Review: tier=review rounds=1 raised=0 fixed=0 dismissed=0 deferred=0",
        "Review: tier=code raised=0 rounds=1 fixed=0 dismissed=0 deferred=0",
        "Review: tier=code rounds=1 raised=0 fixed=0 dismissed=0",
        "Review: tier=code rounds=1 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0",
        "Review: tier=code rounds=1 raised=0 fixed=0 dismissed=0 deferred=0 greptile_rounds=0 greptile_raised=0",
    ] {
        assert_eq!(parse_review_line(malformed), ReviewEvidence::Invalid, "{malformed}");
    }
}

#[tokio::test]
async fn quality_project_read_keeps_evidence_without_bodies() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    let value = serde_json::to_value(read.expect("Project loads")).unwrap();
    let encoded = value.to_string();
    let references = fixture["responses"]["revertBatch1"].to_string();
    assert!(
        references.contains("SENTINEL_PRIVATE_TITLE")
            && references.contains("SENTINEL_PRIVATE_BODY"),
        "a cross-reference carries both sentinels on the wire"
    );
    assert!(
        references.contains("SENTINEL_TARGET_TITLE"),
        "a merged closing pull request's own title carries a sentinel on the wire"
    );
    assert!(!encoded.contains("SENTINEL_PRIVATE_BODY"));
    assert!(!encoded.contains("SENTINEL_PRIVATE_TITLE"));
    assert!(!encoded.contains("SENTINEL_TARGET_TITLE"));
    assert!(!encoded.contains("\"body\""));
    // The CI evidence reads carry run titles, actors, commit messages, author emails,
    // check-run names and output, and run, workflow and check-suite identities; the read keeps
    // a verdict per pull request and none of them.
    let rest: String = ANSWER_ORDER[INSTALLATIONS_ANSWER + 1..]
        .iter()
        .map(|key| fixture["responses"][key].to_string())
        .collect();
    for sentinel in [
        "SENTINEL_RUN_TITLE",
        "sentinel-actor",
        "SENTINEL_HEAD_COMMIT_MESSAGE",
        "SENTINEL_COMMIT_MESSAGE",
        "sentinel-author@example.com",
        "SENTINEL_CHECK_NAME",
        "SENTINEL_CHECK_OUTPUT",
        "97310001",
        "97320001",
        "98130002",
        "99110002",
        "fix/restore-status",
        "81a0000000000000000000000000000000000002",
        "SENTINEL_STATUS_DESCRIPTION",
        "https://SENTINEL_STATUS_LINK",
        "SENTINEL_STATUS_CONTEXT",
        "sentinel-status-poster",
    ] {
        assert!(rest.contains(sentinel), "{sentinel} is on the wire");
        assert!(!encoded.contains(sentinel), "the read carries {sentinel}");
    }
    for key in [
        "workflowId",
        "workflow_id",
        "event",
        "checkSuiteId",
        "check_suite_id",
    ] {
        assert!(
            !encoded.contains(&format!("\"{key}\"")),
            "the read carries {key}"
        );
    }
    assert_eq!(
        value["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == "PVTI_reopen")
            .unwrap()["issue"]["closingPrs"]["reviews"][0]["review"],
        json!({"kind":"recorded","rounds":7})
    );
    let requests = server.raw_requests();
    assert!(requests
        .iter()
        .any(|r| request_body(r).contains("mergedAt body")));
    assert!(requests
        .iter()
        .any(|r| request_body(r).contains("mergedAt title body")));
    for field in ["body", "id", "number", "repository"] {
        let bad = read_with(|key, answer| {
            if key == "itemsPage2" {
                let pr = &mut page2_item(answer, "PVTI_reopen")["content"]
                    ["closedByPullRequestsReferences"]["nodes"][0];
                pr.as_object_mut().unwrap().remove(field);
            }
        })
        .await;
        assert_eq!(
            bad.err(),
            Some(GithubFailure::BadPage),
            "{field} is required"
        );
    }
    let duplicate = read_with(|key, answer| {
        if key == "itemsPage2" {
            let prs = &mut page2_item(answer, "PVTI_restore")["content"]
                ["closedByPullRequestsReferences"]["nodes"];
            prs[1]["id"] = prs[0]["id"].clone();
        }
    })
    .await;
    assert_eq!(duplicate.err(), Some(GithubFailure::BadPage));
    let conflicting_issues = read_with(|key, answer| {
        if key == "itemsPage2" {
            page2_item(answer, "PVTI_restore")["content"]["closedByPullRequestsReferences"]
                ["nodes"][0]["id"] = json!("PR_73");
        }
    })
    .await;
    assert_eq!(conflicting_issues.err(), Some(GithubFailure::BadPage));
    for (what, retained) in [("short", 1), ("overfull", 3)] {
        let bad = read_with(|key, answer| {
            if key == "itemsPage2" {
                let prs = &mut page2_item(answer, "PVTI_restore")["content"]
                    ["closedByPullRequestsReferences"];
                prs["totalCount"] = json!(2);
                prs["nodes"].as_array_mut().unwrap().truncate(retained);
            }
        })
        .await;
        assert_eq!(bad.err(), Some(GithubFailure::BadPage), "{what} inventory");
    }
    let exact = read_with(|key, answer| {
        if key == "itemsPage2" {
            let prs = &mut page2_item(answer, "PVTI_restore")["content"]
                ["closedByPullRequestsReferences"];
            prs["totalCount"] = json!(2);
            prs["nodes"].as_array_mut().unwrap().truncate(2);
        }
        // PR_82 no longer closes an issue, so its references are not asked for.
        if key == "revertBatch1" {
            answer["data"]["nodes"]
                .as_array_mut()
                .unwrap()
                .retain(|pr| pr["id"] != "PR_82");
        }
    })
    .await
    .expect("two nodes satisfy totalCount two");
    assert_eq!(
        item(&exact, "PVTI_restore")
            .issue
            .as_ref()
            .unwrap()
            .closing_prs
            .as_ref()
            .unwrap()
            .reviews
            .len(),
        2
    );
}

#[test]
fn a_corrupt_entry_beside_a_hidden_closing_pull_request_is_a_bad_page() {
    let whole = json!({
        "id": "PR_1", "number": 1, "repository": { "nameWithOwner": "octo-team/flow" },
        "mergedAt": null, "body": ""
    });
    for (case, connection) in [
        (
            "a null entry beside an empty object",
            json!({ "totalCount": 2, "nodes": [null, {}] }),
        ),
        (
            "an empty object and one entry left out",
            json!({ "totalCount": 2, "nodes": [{}] }),
        ),
        (
            "a null entry beside one pull request listed twice",
            json!({ "totalCount": 3, "nodes": [null, whole, whole] }),
        ),
    ] {
        assert_eq!(
            parse_closing_prs(&connection).err(),
            Some(GithubFailure::BadPage),
            "{case}"
        );
    }
}

#[tokio::test]
async fn closing_pull_requests_reduce_to_the_earliest_merge_capped_or_unreadable() {
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    let prs = |id: &str| {
        item(&read, id)
            .issue
            .as_ref()
            .unwrap()
            .closing_prs
            .as_ref()
            .map(|c| (c.merged_at.clone(), c.capped))
    };
    assert_eq!(
        prs("PVTI_restore"),
        Some((Some("2026-08-11T20:00:00Z".to_string()), false)),
        "the earliest merge, not the first listed"
    );
    assert_eq!(
        prs("PVTI_duplicate"),
        Some((None, true)),
        "twelve closed it, ten read"
    );
    assert_eq!(prs("PVTI_open"), Some((None, false)));
    assert_eq!(
        prs("PVTI_prunreadable"),
        None,
        "behind a tolerated FORBIDDEN"
    );
    assert_eq!(
        (read.unreadable_closing_prs, read.closing_prs_capped),
        (1, 1)
    );

    // NOT_FOUND on the connection itself is the other tolerated shape.
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["content"]["closedByPullRequestsReferences"] =
                Value::Null;
            body["errors"].as_array_mut().unwrap().push(json!({
                "type": "NOT_FOUND",
                "path": ["organization", "projectV2", "items", "nodes", 3, "content",
                         "closedByPullRequestsReferences"],
            }));
        }
    })
    .await
    .expect("an unreadable connection is counted, not a failed read");
    assert!(item(&read, "PVTI_open")
        .issue
        .as_ref()
        .unwrap()
        .closing_prs
        .is_none());
    assert_eq!(read.unreadable_closing_prs, 2);
}

// ---- Reverts from the merged closing pull requests' cross-references ----------------------

// A revert in the Project's own repository, as the page receives it.
fn revert(id: &str, number: u64, merged_at: &str) -> Value {
    json!({
        "id": id,
        "number": number,
        "repository": "flowgauge-labs/flow-metrics-dashboard",
        "mergedAt": merged_at
    })
}

#[tokio::test]
async fn a_merged_revert_naming_its_target_is_attached_and_every_near_miss_is_not() {
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    assert_eq!(
        reverts_of(&read, "PR_73"),
        json!([revert("PR_120", 120, "2026-08-13T11:00:00Z")]),
        "PR_120's `Reverts flowgauge-labs/flow-metrics-dashboard#73` alone: not the merged \
             mention with no Reverts line, the Revert \"…\" title whose Reverts line names #70, \
             another repository's `Reverts #73`, the unmerged revert, or the issue"
    );
    assert_eq!(
        reverts_of(&read, "PR_81"),
        json!([
            revert("PR_125", 125, "2026-08-14T09:00:00Z"),
            revert("PR_126", 126, "2026-08-19T15:00:00Z")
        ]),
        "a same-repository `Reverts #81`, and a Revert \"…\" title with no Reverts line"
    );
    assert_eq!(
        reverts_of(&read, "PR_80"),
        json!([]),
        "an unmerged closing pull request has nothing to revert"
    );

    let repo = "flowgauge-labs/flow-metrics-dashboard";
    let names = |source: &str, title: &str, body: &str| {
        names_revert_of(source, title, body, repo, 73, "Ship")
    };
    assert!(
        names(
            repo,
            "Undo",
            "Reverts FlowGauge-Labs/Flow-Metrics-Dashboard#73"
        ),
        "repository names compare case-insensitively"
    );
    assert!(
        names(repo, "Undo", "Context first.\r\n  Reverts #73  \r\nMore."),
        "a Reverts line anywhere in the body, surrounding whitespace aside"
    );
    assert!(
        names(repo, "Revert \"Ship\"", "Reverts #70\nReverts #73"),
        "a line naming the target reverts it beside a line naming another"
    );
    assert!(
        names(repo, "Revert \"Ship\"", "Reverts the ship change"),
        "a Reverts line naming no pull request names no other one"
    );
    assert!(
        !names("flowgauge-labs/website", "Revert \"Ship\"", "Reverts #73"),
        "`#73` written in another repository names that repository's #73"
    );
    assert!(
        !names(
            repo,
            "Undo",
            "Reverts flowgauge-labs/flow-metrics-dashboard#730"
        ),
        "the number matches whole"
    );
    assert!(
        !names(repo, "Undo", "This reverts #73"),
        "Reverts opens the line"
    );
    assert!(
        !names(repo, "Revert Ship", "Rolled back."),
        "a revert title opens with Revert and a quotation mark"
    );
    assert!(
        !names_revert_of(
            repo,
            "Revert \"Change A\"",
            "Rolled back; see #73.",
            repo,
            73,
            "Change B"
        ),
        "a revert of Change A that mentions Change B does not revert Change B"
    );
    assert!(
        names(repo, "Revert \"Ship\"", "Rolled back."),
        "a revert title naming the target's title exactly reverts it"
    );
    assert!(
        names(repo, "Revert \"Ship (#73)\"", "Rolled back."),
        "and so does the squash-commit subject git revert writes, with the target's number"
    );
    for title in ["Revert \"Ship\"", "Revert \"Ship (#73)\""] {
        assert!(
            !names("other-owner/flow-metrics-dashboard", title, "Rolled back."),
            "{title} from another repository names no pull request in the target's"
        );
    }
    assert!(
        names(
            "other-owner/flow-metrics-dashboard",
            "Revert \"Ship\"",
            "Reverts flowgauge-labs/flow-metrics-dashboard#73"
        ),
        "a Reverts line naming the target reverts it from any repository"
    );
    for other in [
        "Revert \"Ship it\"",
        "Revert \"ship\"",
        "Revert \"Ship\" again",
        "Revert \"Ship (#70)\"",
        "Revert \"Ship (#73)",
    ] {
        assert!(
            !names(repo, other, "Rolled back."),
            "{other} names a different title"
        );
    }
    assert!(
        !names(repo, "Revert \"Ship\"", "Reverts #70"),
        "a Reverts line naming another pull request still vetoes the matching title"
    );
}

#[tokio::test]
async fn two_reverts_of_one_target_are_both_attached_each_once() {
    let source = |id: &str, number: u64, merged_at: &str| {
        json!({ "source": {
            "id": id,
            "number": number,
            "repository": { "nameWithOwner": "flowgauge-labs/flow-metrics-dashboard" },
            "mergedAt": merged_at,
            "title": "Back out the rename",
            "body": "Reverts flowgauge-labs/flow-metrics-dashboard#110"
        } })
    };
    let read = read_with(|key, body| {
        if key == "revertBatch1" {
            batch_pull(body, "PR_110")["crossRefs"]["nodes"] = json!([
                source("PR_130", 130, "2026-08-18T09:00:00Z"),
                source("PR_131", 131, "2026-08-20T09:00:00Z"),
                source("PR_130", 130, "2026-08-18T09:00:00Z"),
            ]);
        }
    })
    .await
    .expect("the Project loads");
    assert_eq!(
        reverts_of(&read, "PR_110"),
        json!([
            revert("PR_130", 130, "2026-08-18T09:00:00Z"),
            revert("PR_131", 131, "2026-08-20T09:00:00Z")
        ]),
        "both reverts, PR_130 once though it references PR_110 twice"
    );
}

#[tokio::test]
async fn a_reference_list_with_a_further_page_counts_as_capped() {
    let fixture = project_fixture();
    let read = read_with(|key, body| {
        if key == "revertBatch1" {
            batch_pull(body, "PR_73")["crossRefs"]["pageInfo"]["hasNextPage"] = json!(true);
        }
    })
    .await
    .expect("the Project loads");
    let mut expected = expected_read(&fixture);
    review_mut(&mut expected, "PR_73")["revertsCapped"] = json!(true);
    expected["revertRefsCapped"] = json!(1);
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        expected,
        "the fifty read keep their reverts, PR_73 is marked capped, and the read counts one list \
             as capped"
    );
}

#[tokio::test]
async fn a_refused_reference_source_leaves_that_pull_requests_reverts_unreadable_and_the_rest_whole(
) {
    let fixture = project_fixture();
    for kind in ["FORBIDDEN", "NOT_FOUND"] {
        let read = read_with(|key, body| {
            if key == "revertBatch1" {
                batch_pull(body, "PR_81")["crossRefs"]["nodes"][1]["source"] = Value::Null;
                body["errors"] = json!([{
                    "type": kind,
                    "path": ["nodes", 1, "crossRefs", "nodes", 1, "source"],
                    "message": "Resource not accessible by integration"
                }]);
            }
        })
        .await
        .unwrap_or_else(|e| panic!("{kind}: the Project still loads, not {e}"));
        let mut expected = expected_read(&fixture);
        review_mut(&mut expected, "PR_81")["reverts"] = Value::Null;
        expected["unreadableRevertRefs"] = json!(1);
        assert_eq!(
            serde_json::to_value(&read).unwrap(),
            expected,
            "{kind}: PR_81's reverts are unreadable, its readable PR_125 included, and \
                 everything else is whole"
        );
    }
}

#[tokio::test]
async fn a_cross_reference_batch_that_is_short_reordered_or_malformed_stops_the_load() {
    type BatchEdit = fn(&mut Value);
    let cases: Vec<(&str, BatchEdit)> = vec![
        ("an answer one pull request short", |b| {
            b["data"]["nodes"].as_array_mut().unwrap().pop();
        }),
        ("two pull requests out of order", |b| {
            b["data"]["nodes"].as_array_mut().unwrap().swap(0, 1);
        }),
        ("a null pull request", |b| {
            b["data"]["nodes"][0] = Value::Null
        }),
        ("a reference list without its page info", |b| {
            batch_pull(b, "PR_73")["crossRefs"]
                .as_object_mut()
                .unwrap()
                .remove("pageInfo");
        }),
        ("a null source with no error beside it", |b| {
            batch_pull(b, "PR_73")["crossRefs"]["nodes"][0]["source"] = Value::Null;
        }),
        ("an unmerged source without its merge date", |b| {
            batch_pull(b, "PR_73")["crossRefs"]["nodes"][4]["source"]
                .as_object_mut()
                .unwrap()
                .remove("mergedAt");
        }),
        ("a merge date that is not an instant", |b| {
            batch_pull(b, "PR_73")["crossRefs"]["nodes"][0]["source"]["mergedAt"] =
                json!("2026-08-13");
        }),
        ("a source without its title", |b| {
            batch_pull(b, "PR_73")["crossRefs"]["nodes"][1]["source"]
                .as_object_mut()
                .unwrap()
                .remove("title");
        }),
        ("a source without its repository", |b| {
            batch_pull(b, "PR_73")["crossRefs"]["nodes"][0]["source"]
                .as_object_mut()
                .unwrap()
                .remove("repository");
        }),
    ];
    let fixture = project_fixture();
    for (what, f) in cases {
        let server = queued_http_server(project_answers(&fixture, |key, body| {
            if key == "revertBatch1" {
                f(body);
            }
        }));
        let (read, _) = fetch_project(&server.base, &connected_session()).await;
        assert_eq!(read.err(), Some(GithubFailure::BadPage), "{what}");
        assert_eq!(
            server.raw_requests().len(),
            10,
            "{what}: the load stops at the batch and asks for nothing more"
        );
    }
}

#[tokio::test]
async fn no_merged_closing_pull_request_sends_no_cross_reference_read() {
    let fixture = project_fixture();
    let mut answers = project_answers(&fixture, |key, body| {
        if key.starts_with("itemsPage") {
            for node in body["data"]["organization"]["projectV2"]["items"]["nodes"]
                .as_array_mut()
                .unwrap()
            {
                let prs = node
                    .pointer_mut("/content/closedByPullRequestsReferences/nodes")
                    .and_then(Value::as_array_mut);
                for pr in prs.into_iter().flatten() {
                    pr["mergedAt"] = Value::Null;
                }
            }
        }
    });
    answers.remove(9);
    let server = queued_http_server(answers);
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    let read = read.expect("the Project loads");
    let raw = server.raw_requests();
    assert_eq!(raw.len(), 10, "no cross-reference batch between the reads");
    assert_eq!(
        request_line(&raw[9]),
        "GET /user/installations?per_page=100&page=1 HTTP/1.1"
    );
    assert_eq!(reverts_of(&read, "PR_73"), json!([]));
}
