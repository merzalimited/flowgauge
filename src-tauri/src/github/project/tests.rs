use super::*;
use crate::diagnostics::event_line;
use crate::github::engineering::{project_engineering_fetch_impl, EngineeringFlowRead};
use crate::github::sign_in::{commit_if_current, disconnect_impl, Session};
use crate::github::test_support::{
    aggregate_rate_answer, batch_issue, batch_pull, check_runs_line, ci_kind, ci_of, client,
    compose_staged_value, connected_session, event_statuses, expected_core_read, expected_read,
    fetch_project, has_tokens, installations_body, item, json_response_with_header, no_check_runs,
    no_statuses, ok, on_pr110, page2_item, pending_ids, project_answers, project_fixture,
    queued_http_server, rate_limited, read_pr110, read_until_exhausted, read_with, request_body,
    request_lines, retry_answers, retry_with, review_mut, runs, runs_line, serve_in_order,
    sign_in_again, staged_ci_detail, staged_core_detail, staged_merged_detail, statuses_line,
    unreadable_project_items, with_aggregate_budget, AnswerEdit, ANSWER_ORDER,
    INSTALLATIONS_ANSWER, LOGIN, OID_110, PR110_ANSWER, PR81_ANSWER, PROJECT_REF, REPO, RESET_S,
    TOKEN,
};
use crate::github::{ci_retry_detail, project_detail};
use crate::test_support::{json_response, scripted_http_server_in_turn, ThreadLogCapture};
use serde_json::json;
use std::collections::BTreeSet;
use std::time::{Duration, SystemTime};

// ---- T10: the Project reference is identification, never a destination -------------------

#[test]
fn project_ref_accepts_an_organisation_project_and_refuses_every_other_shape() {
    let accepted = |r: &str| {
        let p = parse_project_ref(r).unwrap_or_else(|e| panic!("{r} refused as {e}"));
        (p.owner, p.number)
    };
    assert_eq!(
        accepted("https://github.com/orgs/flowgauge-labs/projects/7"),
        ("flowgauge-labs".to_string(), 7)
    );
    assert_eq!(
        accepted("https://github.com/orgs/flowgauge-labs/projects/7/"),
        ("flowgauge-labs".to_string(), 7)
    );
    // A view is one saved filter over the same Project, and the query and fragment are that
    // view's own state: the inventory this load returns is the whole Project either way.
    assert_eq!(
        accepted("https://github.com/orgs/flowgauge-labs/projects/7/views/2?filterQuery=is%3Aopen&sliceBy=status#top"),
        ("flowgauge-labs".to_string(), 7)
    );

    for personal in [
        "https://github.com/users/example-user/projects/2",
        "https://github.com/users/example-user/projects/2/views/1",
    ] {
        assert_eq!(
            parse_project_ref(personal).err(),
            Some(GithubFailure::PersonalProject),
            "{personal} names the remedy, not a generic refusal"
        );
    }

    for refused in [
        "https://github.com.evil.example/orgs/o/projects/1",
        "https://api.github.com/orgs/o/projects/1",
        "https://raw.github.com/orgs/o/projects/1",
        "http://github.com/orgs/o/projects/1",
        "https://user:SYNTHETIC-CREDENTIAL@github.com/orgs/o/projects/1",
        "https://github.com:8443/orgs/o/projects/1",
        "https://github.com/orgs/o/projects/0",
        "https://github.com/orgs/o/projects/-3",
        "https://github.com/orgs/o/projects/2147483648",
        "https://github.com/orgs/o/projects/99999999999999999999",
        "https://github.com/orgs/o/projects/7x",
        "https://github.com/orgs/o/projects",
        "https://github.com/orgs/o/projects/7/settings",
        "https://github.com/orgs/o/projects/7/views/0",
        "https://github.com/orgs//projects/7",
        "https://github.com/teams/o/projects/7",
        "https://github.com/orgs/not an org/projects/7",
        "orgs/o/projects/7",
        "",
    ] {
        assert_eq!(
            parse_project_ref(refused).err(),
            Some(GithubFailure::BadProjectRef),
            "{refused} is not an organisation Project reference"
        );
    }
}

// ---- T11: one Project read, complete or refused ------------------------------------------

#[tokio::test]
async fn project_fetch_returns_the_core_inventory_from_the_one_fixed_endpoint() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = connected_session();

    let seen = Mutex::new(Vec::new());
    let read = project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|p| {
        lock_field(&seen).push((p.phase.to_string(), p.loaded, p.total));
    })
    .await
    .expect("the core answers");
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        expected_core_read(&fixture),
        "the core the page receives first is the fixture's expected inventory with no revert, \
             permission or CI evidence"
    );
    assert_eq!(
        *lock_field(&seen),
        vec![
            ("project".to_string(), 0, 0),
            ("fields".to_string(), 2, 4),
            ("fields".to_string(), 4, 4),
            ("items".to_string(), 2, 20),
            ("items".to_string(), 20, 20),
            ("details".to_string(), 20, 20),
        ],
        "progress carries the phase and its counts, nothing from the Project itself"
    );

    let raw = server.raw_requests();
    assert_eq!(
        raw.len(),
        9,
        "one identity read, four pages, one timeline batch and three continuations, and no \
             merged pull request or CI read"
    );
    for r in &raw {
        assert!(
            r.starts_with("POST /graphql HTTP/1.1"),
            "every read goes to its fixed endpoint: {}",
            r.lines().next().unwrap_or("")
        );
        let head = r.to_ascii_lowercase();
        assert!(head.contains(&format!("authorization: bearer {TOKEN}").to_ascii_lowercase()));
        assert!(head.contains("user-agent: flowgauge/"));
        assert!(r.contains("2022-11-28"));
    }
    let body: Vec<String> = raw.iter().map(|r| request_body(r)).collect();
    assert!(
        body[0].contains("\"number\":7") && body[0].contains("\"org\":\"flowgauge-labs\""),
        "the pasted reference travels as variables, never as a destination: {}",
        body[0]
    );
    assert!(
        body[1].contains("fields(first:100,after:$cursor)") && body[1].contains("\"cursor\":null")
    );
    assert!(body[2].contains("\"cursor\":\"FIELDS_1\""));
    assert!(
        body[3].contains("archivedStates:[ARCHIVED,NOT_ARCHIVED]")
            && body[3].contains("items(first:100,after:$cursor")
            && body[3].contains("\"cursor\":null"),
        "archived items are asked for explicitly: {}",
        body[3]
    );
    assert!(
        body[4].contains("\"cursor\":\"ITEMS_1\"") && !body[4].contains("FIELDS_"),
        "each connection walks its own cursor: {}",
        body[4]
    );
    for b in [&body[3], &body[4]] {
        assert!(
            b.contains("fieldValues(first:100)") && !b.contains("fieldValueByName"),
            "the field catalog has both an iteration and a single-select named Status: {b}"
        );
    }
    assert!(
        body[5].contains("nodes(ids:$ids)")
            && body[5].contains(
                "\"ids\":[\"I_a\",\"I_e\",\"I_open\",\"I_addtime\",\"I_reopen\",\
                     \"I_foreign\",\"I_restore\",\"I_rejoined\",\"I_addedclosed\",\
                     \"I_duplicate\",\"I_opendone\",\"I_neverplaced\",\"I_renamed\",\
                     \"I_prunreadable\",\"I_noremoval\",\"I_unrecorded\",\
                     \"I_unrecorded_open\"]"
            ),
        "every issue's Status timeline is asked for by id, in item order: {}",
        body[5]
    );
    assert!(
        body[6].contains("\"id\":\"PVTI_a\"") && body[6].contains("\"cursor\":\"VALUES_a1\""),
        "the item whose field values ran past one page is asked for by id: {}",
        body[6]
    );
    assert!(
        body[7].contains("\"id\":\"I_a\"") && body[7].contains("\"cursor\":\"LABELS_a1\""),
        "and so is the issue whose labels did: {}",
        body[7]
    );
    assert!(
        body[8].contains("\"id\":\"I_reopen\"")
            && body[8].contains("\"cursor\":\"TIMELINE_reopen1\""),
        "and so is the issue whose Status timeline did: {}",
        body[8]
    );
    // The six members with an id of their own share the Common fragment; each other one needs
    // its own, or it would arrive without its field and be taken for a future member.
    let common = [
        "ProjectV2ItemFieldDateValue",
        "ProjectV2ItemFieldIterationValue",
        "ProjectV2ItemFieldMultiSelectValue",
        "ProjectV2ItemFieldNumberValue",
        "ProjectV2ItemFieldSingleSelectValue",
        "ProjectV2ItemFieldTextValue",
    ];
    assert_eq!(FIELD_VALUE_MEMBERS.len(), 13);
    assert!(common.iter().all(|m| FIELD_VALUE_MEMBERS.contains(m)));
    for b in [&body[3], &body[6]] {
        for member in FIELD_VALUE_MEMBERS.iter().filter(|m| !common.contains(m)) {
            assert!(
                b.contains(&format!("... on {member}{{ field{{ ...fieldId }} }}")),
                "{member} is asked for the id of the field it belongs to: {b}"
            );
        }
        assert!(
            b.contains("... on ProjectV2ItemFieldValueCommon{ field{ ...fieldId } }")
                && b.contains(
                    "fragment fieldId on ProjectV2FieldConfiguration{ \
                         ... on ProjectV2FieldCommon{ id } }"
                ),
            "every field value is asked for the id of the field it belongs to: {b}"
        );
    }
    for b in [&body[3], &body[7]] {
        assert!(
            b.contains("nodes{ id name }"),
            "every label is asked for its own id: {b}"
        );
    }
    assert!(
        body[0].contains("rateLimit{ remaining }")
            && body[0]
                .contains("items(first:1,archivedStates:[ARCHIVED,NOT_ARCHIVED]){ totalCount }"),
        "the identity read carries what the budget check needs: {}",
        body[0]
    );
    let item_types = "itemTypes:[PROJECT_V2_ITEM_STATUS_CHANGED_EVENT,\
            ADDED_TO_PROJECT_V2_EVENT,REMOVED_FROM_PROJECT_V2_EVENT,LABELED_EVENT,UNLABELED_EVENT]";
    let membership = "... on AddedToProjectV2Event{ id createdAt project{ id } } \
            ... on RemovedFromProjectV2Event{ id createdAt project{ id } }";
    assert!(
        body[3].contains("closedByPullRequestsReferences(first:10,includeClosedPrs:true)")
            && !body[3].contains("timelineItems"),
        "closing pull requests are read with the items, Status history never is: {}",
        body[3]
    );
    assert!(
        body[3].contains("issueType{ name } subIssuesSummary{ total }")
            && body[4].contains("subIssuesSummary{ total }"),
        "every issue is asked how many sub-issues it has, on every items page: {}",
        body[3]
    );
    assert!(
        body[5].contains(&format!("timelineItems(first:100,{item_types})"))
            && body[8].contains(item_types),
        "Status history and Project membership are read from the issue itself: {}",
        body[5]
    );
    assert!(
        body[5].contains(membership) && body[8].contains(membership),
        "a membership event is asked for its instant and its Project, nothing else: {}",
        body[5]
    );
    for b in [&body[5], &body[8]] {
        assert!(
            b.contains("... on ProjectV2ItemStatusChangedEvent{ id ")
                && b.contains("... on AddedToProjectV2Event{ id ")
                && b.contains("... on RemovedFromProjectV2Event{ id "),
            "every timeline event is asked for its own id: {b}"
        );
    }
    assert!(
        !body.iter().any(|b| b.contains("actor")),
        "who moved a card is never asked for"
    );
}

fn direct_status_value(id: &str, name: &str) -> Value {
    json!({
        "__typename": "ProjectV2ItemFieldSingleSelectValue",
        "field": { "id": id },
        "name": name
    })
}

fn direct_status_fixture() -> Value {
    let mut fixture = project_fixture();
    let fields = &mut fixture["responses"]["fieldsPage2"]["data"]["organization"]["projectV2"]
        ["fields"]["nodes"];
    fields[0]["name"] = json!("Iteration");
    fields[1]["name"] = json!("sTaTuS");
    fixture["expected"]["statusField"]["name"] = json!("sTaTuS");

    // Give the two cards with no fixture Status a direct answer as well. Their original
    // absence is still covered by the seeded inventory test.
    for item in fixture["expected"]["items"].as_array_mut().unwrap() {
        if item["id"] == "PVTI_c" || item["id"] == "PVTI_neverplaced" {
            item["status"] = json!("Ready");
        }
    }
    for (page, statuses) in [
        ("itemsPage1", &["Building", "Shipped"][..]),
        (
            "itemsPage2",
            &[
                "Ready", "Ready", "Shipped", "Building", "Ready", "Shipped", "Building", "Shipped",
                "Ready", "Shipped", "Shipped", "Shipped", "Ready", "Shipped", "Shipped", "Ready",
                "Shipped", "Review",
            ][..],
        ),
    ] {
        let items = fixture["responses"][page]["data"]["organization"]["projectV2"]["items"]
            ["nodes"]
            .as_array_mut()
            .unwrap();
        assert_eq!(items.len(), statuses.len());
        for (item, status) in items.iter_mut().zip(statuses) {
            item.as_object_mut().unwrap().remove("fieldValues");
            item["fieldValueByName"] = direct_status_value("PVTSSF_status", status);
        }
    }
    // Unrequested data must not influence a direct read or become a seed for a fallback.
    fixture["responses"]["itemsPage1"]["data"]["organization"]["projectV2"]["items"]["nodes"][0]
        ["fieldValues"] = json!("malformed unused field values");
    fixture
}

fn direct_core_answers(fixture: &Value) -> Vec<String> {
    let mut answers = project_answers(fixture, |_, _| {});
    answers.truncate(9);
    // The direct read leaves only the label and timeline continuations.
    answers.remove(6);
    answers
}

#[tokio::test]
async fn a_unique_status_is_requested_directly_on_every_inventory_page() {
    let fixture = direct_status_fixture();
    let server = queued_http_server(direct_core_answers(&fixture));
    let read = core_stage(&server.base, &connected_session()).await;
    assert_eq!(
        serde_json::to_value(&read).unwrap(),
        expected_core_read(&fixture),
        "the direct inventory preserves item order, current Status, labels and history"
    );

    let requests = server.raw_requests();
    assert_eq!(requests.len(), 8);
    for (index, cursor) in [(3, Value::Null), (4, json!("ITEMS_1"))] {
        let body: Value = serde_json::from_str(&request_body(&requests[index])).unwrap();
        let query = body["query"].as_str().unwrap();
        assert_eq!(
            body["variables"],
            json!({ "org": "flowgauge-labs", "number": 7, "cursor": cursor, "statusName": "sTaTuS" })
        );
        assert!(
            query.contains("items(first:100,after:$cursor,archivedStates:[ARCHIVED,NOT_ARCHIVED])")
        );
        assert!(query.contains("fieldValueByName(name:$statusName){ __typename"));
        assert!(query
            .contains("... on ProjectV2ItemFieldSingleSelectValue{ field{ ...fieldId } name }"));
        assert!(query.contains("... on ProjectV2FieldCommon{ id }"));
    }
    assert!(requests
        .iter()
        .all(|r| !request_body(r).contains("fieldValues")));
}

fn assert_first_field_values_batch(requests: &[String], ids: &[&str]) {
    let body: Value = serde_json::from_str(&request_body(&requests[5])).unwrap();
    let query = body["query"].as_str().unwrap();
    assert_eq!(
        body["variables"],
        json!({ "ids": ids }),
        "after both inventory pages the first field-values batch must precede the timeline: {query}"
    );
    assert!(
        query.contains("nodes(ids:$ids)")
            && query.contains("... on ProjectV2Item")
            && query.contains("fieldValues(first:100)")
            && !query.contains("$cursor"),
        "the batch asks for first pages only: {query}"
    );
    assert!(
        query.contains("... on ProjectV2ItemFieldValueCommon{ field{ ...fieldId } }")
            && query.contains("... on ProjectV2FieldCommon{ id }"),
        "the batch asks for each field value's field ID: {query}"
    );
    assert_eq!(
        requests
            .iter()
            .map(|request| request_body(request))
            .filter(|body| body.contains("nodes(ids:$ids)") && body.contains("fieldValues("))
            .count(),
        1,
        "there is one batch of first field-values pages"
    );
}

fn assert_item_field_values_continuation(request: &str) {
    let body: Value = serde_json::from_str(&request_body(request)).unwrap();
    assert_eq!(
        body["variables"],
        json!({ "id": "PVTI_a", "cursor": "VALUES_a1" })
    );
    assert!(body["query"]
        .as_str()
        .unwrap()
        .contains("node(id:$id){ ... on ProjectV2Item{ fieldValues(first:100,after:$cursor)"));
}

fn field_values_node(id: &str, page: &Value) -> Value {
    json!({ "__typename": "ProjectV2Item", "id": id, "fieldValues": page })
}

fn complete_building_field_values() -> Value {
    json!({
        "totalCount": 1,
        "pageInfo": { "hasNextPage": false, "endCursor": null },
        "nodes": [direct_status_value("PVTSSF_status", "Building")]
    })
}

#[tokio::test]
async fn an_untrusted_direct_status_uses_field_values_starting_at_page_one() {
    let mut wrong_kind = direct_status_value("PVTSSF_status", "Priority only");
    wrong_kind["__typename"] = json!("ProjectV2ItemFieldTextValue");
    let mut no_name = direct_status_value("PVTSSF_status", "unused");
    no_name.as_object_mut().unwrap().remove("name");
    let mut original = project_fixture();
    let second_page = &mut original["responses"]["itemsPage2"];
    let unset_ids = ["PVTI_c", "PVTI_neverplaced"];
    let unset_nodes =
        unset_ids.map(|id| field_values_node(id, &page2_item(second_page, id)["fieldValues"]));
    let seed = &original["responses"]["itemsPage1"]["data"]["organization"]["projectV2"]["items"]
        ["nodes"][0]["fieldValues"];
    let continuation = &original["responses"]["itemFieldValuesPage2"];

    for (direct, paged) in [
        (direct_status_value("PVTSSF_prio", "Priority only"), true),
        (Value::Null, false),
        (wrong_kind, false),
        (no_name, false),
        (direct_status_value("PVTSSF_status", " "), false),
    ] {
        let mut fixture = direct_status_fixture();
        fixture["responses"]["itemsPage1"]["data"]["organization"]["projectV2"]["items"]["nodes"]
            [0]["fieldValueByName"] = direct.clone();
        for id in unset_ids {
            page2_item(&mut fixture["responses"]["itemsPage2"], id)["fieldValueByName"] =
                Value::Null;
        }
        for item in fixture["expected"]["items"].as_array_mut().unwrap() {
            if unset_ids.iter().any(|id| item["id"] == *id) {
                item["status"] = Value::Null;
            }
        }

        let mut answers = direct_core_answers(&fixture);
        let first = if paged {
            answers.insert(6, json_response(200, continuation));
            seed.clone()
        } else {
            complete_building_field_values()
        };
        answers.insert(
            5,
            ok(&json!({
                "data": { "nodes": [field_values_node("PVTI_a", &first), unset_nodes[0], unset_nodes[1]] }
            })),
        );
        let server = queued_http_server(answers);
        let state = connected_session();
        let read = project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|_| {}).await;
        let requests = server.raw_requests();
        assert_first_field_values_batch(&requests, &["PVTI_a", "PVTI_c", "PVTI_neverplaced"]);
        assert_eq!(requests.len(), if paged { 10 } else { 9 });
        assert!(request_body(&requests[6]).contains("timelineItems(first:100"));
        if paged {
            assert_item_field_values_continuation(&requests[7]);
        }

        let read = read.expect("the core answers");
        assert_eq!(
            item(&read, "PVTI_a").status.as_deref(),
            Some("Building"),
            "{direct}"
        );
        assert_eq!(
            serde_json::to_value(&read).unwrap(),
            expected_core_read(&fixture)
        );
    }
}

#[tokio::test]
async fn a_failed_required_field_values_read_refuses_the_core() {
    let mut fixture = direct_status_fixture();
    fixture["responses"]["itemsPage1"]["data"]["organization"]["projectV2"]["items"]["nodes"][0]
        ["fieldValueByName"] = Value::Null;
    let null_page = field_values_node("PVTI_a", &Value::Null);
    let wrong_item = field_values_node("PVTI_wrong", &complete_building_field_values());
    for (answer, expected) in [
        (
            ok(&json!({ "data": { "nodes": [null_page] } })),
            GithubFailure::BadPage,
        ),
        (
            ok(&json!({ "data": { "nodes": [wrong_item] } })),
            GithubFailure::BadPage,
        ),
        (
            json_response(
                200,
                &json!({
                    "data": { "nodes": [null_page] },
                    "errors": [{ "type": "FORBIDDEN", "path": ["nodes", 0, "fieldValues"] }]
                }),
            ),
            GithubFailure::ProjectUnreadable,
        ),
    ] {
        let mut answers = direct_core_answers(&fixture);
        answers.truncate(5);
        answers.push(answer);
        // Record any request made after the failed batch, even after the script runs out.
        let server = scripted_http_server_in_turn(vec![("POST /graphql".into(), answers)]);
        let state = connected_session();
        let read = project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|_| {}).await;
        let requests = server.raw_requests();
        assert_first_field_values_batch(&requests, &["PVTI_a"]);
        assert_eq!(
            requests.len(),
            6,
            "a failed batch stops before the timeline"
        );
        assert_eq!(read.err(), Some(expected));
        assert!(lock_field(&state.project_merged_pending).is_none());
    }
}

// The page runs the core, then the merged stage, then the CI stage, and composes their answers:
// together they ask what the single read asked, in its order, and end with the value it gave.
#[tokio::test]
async fn staged_project_read_ends_with_the_value_the_single_read_gave() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = connected_session();

    let core = project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|_| {})
        .await
        .expect("the core answers");
    assert_eq!(
        server.raw_requests().len(),
        9,
        "the core answers before any merged pull request or CI request"
    );
    let merged = project_merged_fetch_impl(&client(), &server.base, &state)
        .await
        .expect("the merged stage answers");
    let merged = serde_json::to_value(merged).unwrap();
    let settled = Mutex::new(Vec::new());
    let ci = project_ci_fetch_impl(&client(), &server.base, &state, None, &|batch| {
        lock_field(&settled).extend(batch.into_iter().map(|update| update.id));
    })
    .await
    .expect("the CI stage answers");
    let ci = serde_json::to_value(ci).unwrap();
    assert_eq!(
        compose_staged_value(&core, &merged, Some(&ci)),
        expected_read(&fixture),
        "the stages compose to the fixture's expected read, revert and CI evidence included"
    );

    let updates = merged["updates"].as_array().unwrap();
    let ids: BTreeSet<&str> = updates.iter().map(|u| u["id"].as_str().unwrap()).collect();
    assert_eq!(
        (ids.len(), updates.len()),
        (15, 15),
        "one update per distinct closing pull request, merged or not: {ids:?}"
    );
    assert_eq!(
        updates.iter().find(|u| u["id"] == "PR_80"),
        Some(&json!({ "id": "PR_80", "reverts": [], "revertsCapped": false, "ci": null })),
        "an unmerged closing pull request has no reverts and no CI to read"
    );
    let not_read: BTreeSet<&str> = updates
        .iter()
        .filter(|u| u["ci"] == ci_kind("notread"))
        .map(|u| u["id"].as_str().unwrap())
        .collect();
    let routed = ["PR_73", "PR_81", "PR_82", "PR_110"];
    assert_eq!(
        not_read,
        routed.into_iter().collect::<BTreeSet<_>>(),
        "the merged stage owes CI for exactly the routed pull requests"
    );
    let ci_ids: Vec<&str> = ci["updates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ci_ids, routed,
        "one CI update per routed pull request, in read order"
    );
    assert_eq!(
        *lock_field(&settled),
        routed,
        "each verdict also settles in its own batch"
    );

    let raw = server.raw_requests();
    assert_eq!(
        raw.len(),
        24,
        "one identity read, four pages, one timeline batch, three continuations, one \
             cross-reference batch, one installations page, thirteen CI evidence reads"
    );
    let repo = "/repos/flowgauge-labs/flow-metrics-dashboard";
    let rest = [
        "/user/installations?per_page=100&page=1".to_string(),
        format!(
            "{repo}/actions/runs?branch=fix%2Freopen\
                 &created=*..2026-08-10T15%3A40%3A00Z&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/73a0000000000000000000000000000000000002/check-runs\
                 ?filter=all&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/73a0000000000000000000000000000000000002/statuses?per_page=100&page=1"
        ),
        format!(
            "{repo}/actions/runs?branch=fix%2Frestore-status\
                 &created=*..2026-08-12T08%3A00%3A00Z&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/81a0000000000000000000000000000000000002/check-runs\
                 ?filter=all&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/81a0000000000000000000000000000000000002/statuses?per_page=100&page=1"
        ),
        format!(
            "{repo}/actions/runs?branch=fix%2Frestore-order\
                 &created=*..2026-08-11T20%3A00%3A00Z&per_page=100&page=1"
        ),
        format!("{repo}/pulls/82/commits?per_page=100&page=1"),
        format!(
            "{repo}/commits/82a0000000000000000000000000000000000002/check-runs\
                 ?filter=all&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/82a0000000000000000000000000000000000002/statuses?per_page=100&page=1"
        ),
        format!(
            "{repo}/actions/runs?branch=feature%2Frename-column\
                 &created=*..2026-08-17T10%3A30%3A00Z&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/110a000000000000000000000000000000000001/check-runs\
                 ?filter=all&per_page=100&page=1"
        ),
        format!(
            "{repo}/commits/110a000000000000000000000000000000000001/statuses?per_page=100&page=1"
        ),
    ];
    for (i, r) in raw.iter().enumerate() {
        let line = if i < 10 {
            "POST /graphql HTTP/1.1".to_string()
        } else {
            format!("GET {} HTTP/1.1", rest[i - 10])
        };
        assert!(
            r.starts_with(&line),
            "every read goes to its fixed endpoint: {}",
            r.lines().next().unwrap_or("")
        );
        let head = r.to_ascii_lowercase();
        assert!(head.contains(&format!("authorization: bearer {TOKEN}").to_ascii_lowercase()));
        assert!(head.contains("user-agent: flowgauge/"));
        assert!(r.contains("2022-11-28"));
    }
    let batch = request_body(&raw[9]);
    assert!(
        batch.contains(
            "nodes(ids:$ids){ ... on PullRequest{ id crossRefs: timelineItems(first:50, \
                 itemTypes:[CROSS_REFERENCED_EVENT]){ pageInfo{ hasNextPage } nodes{ \
                 ... on CrossReferencedEvent{ source{ ... on PullRequest{ id number \
                 repository{ nameWithOwner } mergedAt title body } } } } } \
                 title headRefOid headRefName createdAt headRepository{ nameWithOwner } \
                 draftEvents: timelineItems(first:20, \
                 itemTypes:[READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT]){ \
                 pageInfo{ hasNextPage } nodes{ __typename \
                 ... on ReadyForReviewEvent{ createdAt } \
                 ... on ConvertToDraftEvent{ createdAt } } } \
                 forcePushes: timelineItems(first:1, \
                 itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){ totalCount } } } }"
        ) && batch.contains("\"ids\":[\"PR_73\",\"PR_81\",\"PR_82\",\"PR_110\"]"),
        "the merged closing pull requests' cross-references and heads are asked for by id, \
             once each, in item order, and the unmerged PR_80 is not: {}",
        batch
    );
}

#[tokio::test]
async fn project_ci_reads_only_merges_in_the_last_thirty_days() {
    use crate::github::test_support::{
        ci_window_cache, ci_window_read_at, ci_window_server, fetch_project_with, read_count,
        rest_ci_reads, CI_FUTURE, CI_OLD,
    };
    use crate::test_support::TempDir;

    let tmp = TempDir::new("project-ci-window");
    let cache = ci_window_cache(&tmp, "PR_73", "PR_81");
    let read_at = ci_window_read_at();
    let outside = json!({"kind":"outsidewindow","readAt":read_at});
    for all_old in [false, true] {
        let mut fixture = project_fixture();
        let page = &mut fixture["responses"]["itemsPage2"];
        for (item, index, at) in [
            ("PVTI_reopen", 0, CI_OLD),
            ("PVTI_restore", 1, CI_FUTURE),
            ("PVTI_restore", 2, "2026-08-02T00:00:00Z"),
            ("PVTI_renamed", 0, read_at.as_str()),
        ] {
            let links = &mut page2_item(page, item)["content"]["closedByPullRequestsReferences"];
            links["nodes"][index]["mergedAt"] = json!(if all_old { CI_OLD } else { at });
        }
        let duplicate =
            page2_item(page, "PVTI_renamed")["content"]["closedByPullRequestsReferences"].clone();
        page2_item(page, "PVTI_noremoval")["content"]["closedByPullRequestsReferences"] = duplicate;
        for pull in fixture["responses"]["revertBatch1"]["data"]["nodes"]
            .as_array_mut()
            .unwrap()
        {
            pull["createdAt"] = json!("2026-07-31T09:00:00Z");
            pull["draftEvents"]["nodes"] = json!([]);
        }
        let server = ci_window_server(
            project_answers(&fixture, |_, _| {}),
            INSTALLATIONS_ANSWER + 1,
            all_old,
        );
        let state = connected_session();
        let (result, _) = fetch_project_with(&server.base, &state, Some(&cache)).await;
        let mut read = result.unwrap();
        let old = review_mut(&mut read.value, "PR_73");
        assert_eq!(old["review"], json!({"kind":"recorded","rounds":7}));
        assert_eq!(old["reverts"][0]["id"], "PR_120");
        assert!(ci_of(&read, "PR_80").is_null());
        assert!(lock_field(&state.project_ci_pending).is_none());
        assert!(pending_ids(&state).is_none());
        if all_old {
            assert_eq!(rest_ci_reads(&server), 0);
            assert!(read.ci_detail.is_none());
            assert_eq!(read_count(&read.merged_detail, "ci_route_actions"), 0);
            for id in ["PR_73", "PR_81", "PR_82", "PR_110"] {
                assert_eq!(ci_of(&read, id), outside);
            }
            continue;
        }
        let requests = request_lines(&server);
        assert_eq!(rest_ci_reads(&server), 6);
        assert!(requests[11].contains("branch=fix%2Frestore-order"));
        assert!(requests[14].contains("branch=feature%2Frename-column"));
        assert_eq!(read.settled, ["PR_82", "PR_110"]);
        assert_eq!(read_count(read.ci_detail.as_ref().unwrap(), "ci_cached"), 0);
        assert_eq!(read_count(&read.merged_detail, "ci_route_actions"), 2);
        assert_eq!(ci_of(&read, "PR_73"), outside);
        assert_eq!(ci_of(&read, "PR_81"), outside);
        for id in ["PR_82", "PR_110"] {
            assert_eq!(ci_of(&read, id), ci_kind("nochecks"));
        }
    }
}

async fn core_stage(base: &str, state: &GithubSession) -> GithubProjectRead {
    project_fetch_impl(&client(), base, state, PROJECT_REF, &|_| {})
        .await
        .expect("the core answers")
}

async fn merged_stage(
    base: &str,
    state: &GithubSession,
) -> Result<GithubProjectMergedRead, GithubFailure> {
    project_merged_fetch_impl(&client(), base, state).await
}

async fn ci_stage(base: &str, state: &GithubSession) -> Result<GithubProjectCiRead, GithubFailure> {
    project_ci_fetch_impl(&client(), base, state, None, &|_| {}).await
}

// A stage reads only what the current sign-in's last read left owed, and only once: with nothing
// owed, or owed under another sign-in, it refuses before it asks GitHub anything.
#[tokio::test]
async fn project_stage_commands_refuse_without_a_current_pending_read() {
    let fixture = project_fixture();
    let refused = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = connected_session();
    assert_eq!(
        merged_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "no read has left a merged stage owed"
    );
    assert_eq!(
        ci_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "nor a CI stage"
    );

    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    assert_eq!(
        ci_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "the CI stage waits for the merged one"
    );
    merged_stage(&server.base, &state)
        .await
        .expect("the merged stage reads what the core left owed");
    assert_eq!(
        merged_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "and reads it once"
    );
    sign_in_again(&state);
    assert_eq!(
        ci_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "CI owed under the last sign-in is not read under the next"
    );

    let state = connected_session();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    sign_in_again(&state);
    assert_eq!(
        merged_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "nor is a merged stage"
    );
    assert!(
        refused.raw_requests().is_empty(),
        "a refused stage asks GitHub nothing"
    );
}

// A stage with work owed reaches the credential: a token that lapsed since the read that left the
// work is refused locally, so the stage asks GitHub nothing.
#[tokio::test]
async fn a_project_stage_read_without_a_live_credential_asks_nothing() {
    let fixture = project_fixture();
    for stage in ["merged", "ci"] {
        let server = queued_http_server(project_answers(&fixture, |_, _| {}));
        let state = connected_session();
        core_stage(&server.base, &state).await;
        if stage == "ci" {
            merged_stage(&server.base, &state)
                .await
                .expect("the merged stage reads what the core left owed");
        }
        let sent = server.raw_requests().len();
        lock_field(&state.cell).current.as_mut().unwrap().expires_at = SystemTime::now();
        let refused = if stage == "merged" {
            merged_stage(&server.base, &state).await.err()
        } else {
            ci_stage(&server.base, &state).await.err()
        };
        assert_eq!(refused, Some(GithubFailure::AuthExpired), "{stage}");
        assert_eq!(
            server.raw_requests().len(),
            sent,
            "{stage}: a stage with no live credential asks GitHub nothing"
        );
    }
}

// Disconnect clears what the last read left owed, not only fences it: the epoch it moves already
// refuses every stage, so only the slots themselves show that nothing of the read stays held.
#[tokio::test]
async fn disconnect_clears_the_pending_project_stages() {
    let fixture = project_fixture();
    let state = connected_session();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    assert!(lock_field(&state.project_merged_pending).is_some());
    disconnect_impl(&state, None);
    assert!(
        lock_field(&state.project_merged_pending).is_none(),
        "the merged stage owed goes with the sign-in"
    );
    assert!(lock_field(&state.project_ci_pending).is_none());

    let state = connected_session();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    merged_stage(&server.base, &state)
        .await
        .expect("the merged stage reads what the core left owed");
    assert!(lock_field(&state.project_ci_pending).is_some());
    disconnect_impl(&state, None);
    assert!(
        lock_field(&state.project_ci_pending).is_none(),
        "the CI stage owed goes with the sign-in"
    );
}

// A new core read replaces whatever the last read left owed: the retry set a spent budget left,
// a merged stage, and a CI stage.
#[tokio::test]
async fn project_core_read_replaces_the_pending_stages_of_the_last_read() {
    let fixture = project_fixture();
    let state = connected_session();
    read_until_exhausted(&state, None).await;
    assert!(pending_ids(&state).is_some());
    let last = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&last.base, &state).await;
    assert_eq!(
        pending_ids(&state),
        None,
        "the retry set an earlier read left is gone"
    );

    // On the next read's board PR_110 is no longer merged, so its merged stage reads three.
    let next = queued_http_server(project_answers(&fixture, |key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_renamed")["content"]["closedByPullRequestsReferences"]
                ["nodes"][0]["mergedAt"] = Value::Null;
        }
        if key == "revertBatch1" {
            body["data"]["nodes"]
                .as_array_mut()
                .unwrap()
                .retain(|pr| pr["id"] != "PR_110");
        }
    }));
    core_stage(&next.base, &state).await;
    merged_stage(&next.base, &state)
        .await
        .expect("the merged stage reads the next read's pull requests");
    let batch = request_body(&next.raw_requests()[9]);
    assert!(
        batch.contains("\"ids\":[\"PR_73\",\"PR_81\",\"PR_82\"]"),
        "the merged stage is the next read's, not the last one's: {batch}"
    );
    assert_eq!(
        last.raw_requests().len(),
        9,
        "the last read's merged stage is never read"
    );

    let newest = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&newest.base, &state).await;
    assert_eq!(
        ci_stage(&newest.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "the CI stage the next read left owed is gone"
    );
    assert_eq!(newest.raw_requests().len(), 9, "and asks GitHub nothing");
    merged_stage(&newest.base, &state)
        .await
        .expect("the newest read's merged stage answers");
}

// ---- The Project engineering stage: read only what this process chose ---------------------

async fn engineering_stage(
    base: &str,
    state: &GithubSession,
) -> Result<Vec<EngineeringFlowRead>, GithubFailure> {
    project_engineering_fetch_impl(&client(), base, state, &|_| {}).await
}

// The repositories the last core read left owed, as (id, name), in the order they will be read.
fn engineering_owed(state: &GithubSession) -> Option<Vec<(String, String)>> {
    lock_field(&state.project_engineering_pending)
        .as_ref()
        .map(|pending| {
            pending
                .repositories
                .iter()
                .map(|r| (r.id.clone(), r.name_with_owner.clone()))
                .collect()
        })
}

// The fixture's answers with its pull request item living in the named repository.
fn answers_with_pull_request_item_in(fixture: &Value, id: &str, name: &str) -> Vec<String> {
    let (id, name) = (id.to_string(), name.to_string());
    project_answers(fixture, move |key, body| {
        if key == "itemsPage1" {
            let item = body["data"]["organization"]["projectV2"]["items"]["nodes"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|n| n["id"] == "PVTI_b")
                .expect("the pull request item is on the first items page");
            item["content"]["repository"] = json!({ "id": id, "nameWithOwner": name });
        }
    })
}

const BOARD_REPOSITORY: &str = "flowgauge-labs/flow-metrics-dashboard";
const ELSEWHERE: &str = "flowgauge-labs/elsewhere";

// The engineering stage takes no repository from the page: it reads what the current sign-in's
// last core read left owed, once, and with nothing owed it refuses before it asks GitHub anything.
#[tokio::test]
async fn the_project_engineering_stage_refuses_without_a_current_pending_read() {
    let fixture = project_fixture();
    let refused = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = connected_session();
    assert_eq!(
        engineering_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "no read has left an engineering stage owed"
    );

    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    assert!(
        engineering_owed(&state).is_some(),
        "the core read leaves the engineering stage owed"
    );
    sign_in_again(&state);
    let generation = state.pull_generation.load(Ordering::SeqCst);
    assert_eq!(
        engineering_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "an engineering stage owed under the last sign-in is not read under the next"
    );
    assert_eq!(
        state.pull_generation.load(Ordering::SeqCst),
        generation,
        "and its refusal takes the floor from no read in flight"
    );

    // A stage that fails took what was owed with it: the page asks for a load, never a second try.
    let state = connected_session();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    lock_field(&state.cell).current.as_mut().unwrap().expires_at = SystemTime::now();
    assert_eq!(
        engineering_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::AuthExpired),
        "the stage reached the credential, so it had taken what was owed"
    );
    assert_eq!(
        engineering_stage(&refused.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "and what was owed is read once"
    );
    assert!(
        refused.raw_requests().is_empty(),
        "a refused stage asks GitHub nothing"
    );
}

// Disconnect clears the repositories the last read left owed, not only fences them.
#[tokio::test]
async fn disconnect_clears_the_pending_project_engineering_stage() {
    let fixture = project_fixture();
    let state = connected_session();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    core_stage(&server.base, &state).await;
    assert!(lock_field(&state.project_engineering_pending).is_some());
    disconnect_impl(&state, None);
    assert!(
        lock_field(&state.project_engineering_pending).is_none(),
        "the engineering stage owed goes with the sign-in"
    );
}

// What is owed is the repositories GitHub's own answer named for the board's issue and pull
// request items, most items first: a draft and a redacted item name none, and each core read
// replaces what the last one left. The stage then asks GitHub about those repositories and no
// other, and leaves the CI stage the merged read owed in place.
#[tokio::test]
async fn the_project_engineering_stage_reads_only_the_repositories_github_answered_with() {
    let fixture = project_fixture();
    let state = connected_session();
    let server = queued_http_server(answers_with_pull_request_item_in(
        &fixture,
        "R_elsewhere",
        ELSEWHERE,
    ));
    core_stage(&server.base, &state).await;
    assert_eq!(
        engineering_owed(&state),
        Some(vec![
            ("R_a".to_string(), BOARD_REPOSITORY.to_string()),
            ("R_elsewhere".to_string(), ELSEWHERE.to_string()),
        ]),
        "the seventeen issues' repository, then the pull request item's"
    );

    let next = queued_http_server(answers_with_pull_request_item_in(
        &fixture,
        "R_a",
        BOARD_REPOSITORY,
    ));
    core_stage(&next.base, &state).await;
    assert_eq!(
        engineering_owed(&state),
        Some(vec![("R_a".to_string(), BOARD_REPOSITORY.to_string())]),
        "the next read's repositories replace the last read's"
    );

    let server = queued_http_server(answers_with_pull_request_item_in(
        &fixture,
        "R_elsewhere",
        ELSEWHERE,
    ));
    core_stage(&server.base, &state).await;
    merged_stage(&server.base, &state)
        .await
        .expect("the merged stage reads what the core left owed");
    let empty_pulls = |id: &str, name: &str| {
        json!({ "data": { "node": { "id": id, "nameWithOwner": name, "pullRequests": {
            "totalCount": 0,
            "pageInfo": { "hasNextPage": false, "endCursor": null },
            "nodes": []
        } } } })
    };
    let grants = json!({ "deployments": "read", "pull_requests": "read", "metadata": "read" });
    let mut answers = vec![aggregate_rate_answer(500, 500)];
    answers.extend(with_aggregate_budget(
        [
            empty_pulls("R_a", BOARD_REPOSITORY),
            empty_pulls("R_elsewhere", ELSEWHERE),
            installations_body(&[("flowgauge-labs", grants)]),
            json!([]),
            json!([]),
            json!([]),
            json!([]),
        ]
        .iter()
        .map(|body| json_response(200, body))
        .collect(),
    ));
    let engineering = queued_http_server(answers);
    let read = engineering_stage(&engineering.base, &state)
        .await
        .expect("the engineering stage reads what the core left owed");
    let read = serde_json::to_value(read).unwrap();
    let answered: Vec<&Value> = read
        .as_array()
        .unwrap()
        .iter()
        .map(|member| &member["repositoryId"])
        .collect();
    assert_eq!(
        answered,
        ["R_a", "R_elsewhere"],
        "one answer per owed repository"
    );
    let pulls = "pulls?state=closed&sort=created&direction=desc&per_page=100&page=1";
    assert_eq!(
        request_lines(&engineering),
        [
            "GET /rate_limit HTTP/1.1".to_string(),
            "POST /graphql HTTP/1.1".to_string(),
            "POST /graphql HTTP/1.1".to_string(),
            "GET /user/installations?per_page=100&page=1 HTTP/1.1".to_string(),
            format!("GET /repos/{BOARD_REPOSITORY}/deployments?per_page=100&page=1 HTTP/1.1"),
            format!("GET /repos/{BOARD_REPOSITORY}/{pulls} HTTP/1.1"),
            format!("GET /repos/{ELSEWHERE}/deployments?per_page=100&page=1 HTTP/1.1"),
            format!("GET /repos/{ELSEWHERE}/{pulls} HTTP/1.1"),
        ],
        "the stage asks about the owed repositories and nothing else"
    );
    let raw = engineering.raw_requests();
    for (request, id) in raw[1..3].iter().zip(["R_a", "R_elsewhere"]) {
        let body: Value = serde_json::from_str(&request_body(request)).unwrap();
        assert_eq!(
            body["variables"],
            json!({ "repositoryId": id, "cursor": null })
        );
    }
    assert!(
        lock_field(&state.project_ci_pending).is_some(),
        "the CI stage the merged read left owed is still owed"
    );
    let sent = raw.len();
    assert_eq!(
        engineering_stage(&engineering.base, &state).await.err(),
        Some(GithubFailure::NothingPending),
        "a stage that answered took what was owed with it"
    );
    assert_eq!(
        engineering.raw_requests().len(),
        sent,
        "so a second ask sends GitHub nothing"
    );
}

// The engineering read asks for a repository by its id and checks the name it answers with, so a
// Project read that names one repository two ways, or leaves a pull request card without its
// repository, is refused rather than owed.
#[tokio::test]
async fn a_project_read_refuses_a_repository_it_cannot_name_once() {
    let fixture = project_fixture();
    let unnamed = project_answers(&fixture, |key, body| {
        if key == "itemsPage1" {
            body["data"]["organization"]["projectV2"]["items"]["nodes"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|n| n["id"] == "PVTI_b")
                .expect("the pull request item is on the first items page")["content"]
                .as_object_mut()
                .unwrap()
                .remove("repository");
        }
    });
    for (what, answers, expected) in [
        (
            "one id under two names",
            answers_with_pull_request_item_in(&fixture, "R_a", ELSEWHERE),
            GithubFailure::InconsistentInventory,
        ),
        (
            "one name under two ids",
            answers_with_pull_request_item_in(&fixture, "R_elsewhere", BOARD_REPOSITORY),
            GithubFailure::InconsistentInventory,
        ),
        (
            "a pull request card without its repository",
            unnamed,
            GithubFailure::BadJson,
        ),
    ] {
        let server = queued_http_server(answers);
        let state = connected_session();
        let refusal = project_fetch_impl(&client(), &server.base, &state, PROJECT_REF, &|_| {})
            .await
            .err();
        assert_eq!(refusal, Some(expected), "{what}");
        assert!(engineering_owed(&state).is_none(), "{what}");
    }
}

#[tokio::test]
async fn a_redacted_item_is_inventory_not_a_failed_request() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = connected_session();
    let read = fetch_project(&server.base, &state)
        .await
        .0
        .expect("a redacted item does not fail the read");
    assert_eq!(read.items.len(), 20);
    let redacted = read
        .items
        .iter()
        .find(|i| i.item_type == "REDACTED")
        .expect("the redacted item is an inventory member");
    assert!(
        redacted.issue.is_none() && redacted.content_type.is_none(),
        "with nothing behind it the app may read"
    );
    assert_eq!(
        read.items.iter().filter(|i| i.issue.is_some()).count(),
        17,
        "the seventeen issues are the only items carrying an issue"
    );
}

#[tokio::test]
async fn a_page_that_cannot_be_walked_stops_the_load() {
    let fixture = project_fixture();
    let cases: Vec<(&str, usize, AnswerEdit)> = vec![
        (
            "a page promising more but naming no cursor",
            4,
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage1" {
                    body["data"]["organization"]["projectV2"]["items"]["pageInfo"]["endCursor"] =
                        Value::Null;
                }
            }),
        ),
        (
            "a cursor the load has already walked",
            5,
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    body["data"]["organization"]["projectV2"]["items"]["pageInfo"] =
                        json!({ "hasNextPage": true, "endCursor": "ITEMS_1" });
                }
            }),
        ),
        (
            "a connection that came back null",
            4,
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage1" {
                    body["data"]["organization"]["projectV2"]["items"] = Value::Null;
                }
            }),
        ),
    ];
    for (what, requests, edit) in cases {
        let server = queued_http_server(project_answers(&fixture, |k, b| edit(k, b)));
        let state = connected_session();
        let (read, _) = fetch_project(&server.base, &state).await;
        assert_eq!(read.err(), Some(GithubFailure::BadPage), "{what}");
        assert_eq!(
            server.raw_requests().len(),
            requests,
            "{what}: the load stops there and asks for nothing more"
        );
    }
}

#[tokio::test]
async fn an_inventory_that_does_not_add_up_stops_the_load() {
    let fixture = project_fixture();
    let cases: Vec<(&str, AnswerEdit)> = vec![
        (
            "a total that changed under the load",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    body["data"]["organization"]["projectV2"]["items"]["totalCount"] = json!(9);
                }
            }),
        ),
        (
            "fewer items than the Project said it held",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    let nodes = &mut body["data"]["organization"]["projectV2"]["items"]["nodes"];
                    *nodes = json!([nodes[0].clone()]);
                    // The tolerated errors pointed at items this edit removed.
                    body.as_object_mut().unwrap().remove("errors");
                }
            }),
        ),
        (
            "the same item handed back twice",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    body["data"]["organization"]["projectV2"]["items"]["nodes"][0]["id"] =
                        json!("PVTI_a");
                }
            }),
        ),
    ];
    for (what, edit) in cases {
        let server = queued_http_server(project_answers(&fixture, |k, b| edit(k, b)));
        let state = connected_session();
        let (read, _) = fetch_project(&server.base, &state).await;
        assert_eq!(
            read.err(),
            Some(GithubFailure::InconsistentInventory),
            "{what}"
        );
    }
}

// A second page that hands back a node the first already held, in place of the one it owed.
// The cursors differ and the total holds, so only the node's identity gives it away.
#[tokio::test]
async fn a_nested_page_that_repeats_a_node_while_omitting_another_stops_the_load() {
    let label_value = json!({
        "__typename": "ProjectV2ItemFieldLabelValue",
        "field": { "id": "PVTF_labels" }
    });
    let reopen_first_move = project_fixture()["responses"]["timelineBatch1"]["data"]["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["id"] == "I_reopen")
        .unwrap()["timelineItems"]["nodes"][0]
        .clone();
    let cases: Vec<(&str, AnswerEdit)> = vec![
        (
            "a label repeated in place of ready-for-review",
            Box::new(|key: &str, body: &mut Value| {
                if key == "issueLabelsPage2" {
                    body["data"]["node"]["labels"]["nodes"] =
                        json!([{ "id": "LA_bug", "name": "bug" }]);
                }
            }),
        ),
        (
            "the Priority value repeated in place of Status",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemFieldValuesPage2" {
                    body["data"]["node"]["fieldValues"]["nodes"] = json!([{
                        "__typename": "ProjectV2ItemFieldSingleSelectValue",
                        "name": "High",
                        "field": { "id": "PVTSSF_prio" }
                    }]);
                }
            }),
        ),
        (
            "a value without an id of its own repeated in place of Status",
            Box::new(move |key: &str, body: &mut Value| match key {
                "itemsPage1" => {
                    body["data"]["organization"]["projectV2"]["items"]["nodes"]
                        .as_array_mut()
                        .unwrap()
                        .iter_mut()
                        .find(|n| n["id"] == "PVTI_a")
                        .unwrap()["fieldValues"]["nodes"][0] = label_value.clone();
                }
                "itemFieldValuesPage2" => {
                    body["data"]["node"]["fieldValues"]["nodes"] = json!([label_value.clone()]);
                }
                _ => {}
            }),
        ),
        (
            "a Status move repeated in place of the reopening",
            Box::new(move |key: &str, body: &mut Value| {
                if key == "issueTimelinePage2" {
                    body["data"]["node"]["timelineItems"]["nodes"][0] = reopen_first_move.clone();
                }
            }),
        ),
    ];
    let mut outcomes = Vec::new();
    let mut refusals = Vec::new();
    for (what, edit) in cases {
        outcomes.push((what, read_with(|k, b| edit(k, b)).await.err()));
        refusals.push((what, Some(GithubFailure::InconsistentInventory)));
    }
    assert_eq!(outcomes, refusals);
}

// The schema makes every one of these identities non-null, so a node arriving without one is
// a malformed answer: skipped, it could hide a repeat in place of a node the page owed.
#[tokio::test]
async fn a_known_node_without_its_identity_stops_the_load() {
    let unfielded_label_value = json!({ "__typename": "ProjectV2ItemFieldLabelValue" });
    let cases: Vec<(&str, AnswerEdit)> = vec![
        (
            "a label without an id repeated in place of ready-for-review",
            Box::new(|key: &str, body: &mut Value| match key {
                "itemsPage1" => {
                    body["data"]["organization"]["projectV2"]["items"]["nodes"][0]["content"]
                        ["labels"]["nodes"][0] = json!({ "name": "bug" });
                }
                "issueLabelsPage2" => {
                    body["data"]["node"]["labels"]["nodes"] = json!([{ "name": "bug" }]);
                }
                _ => {}
            }),
        ),
        (
            "a label value without its field repeated in place of Status",
            Box::new(move |key: &str, body: &mut Value| match key {
                "itemsPage1" => {
                    body["data"]["organization"]["projectV2"]["items"]["nodes"][0]["fieldValues"]
                        ["nodes"][0] = unfielded_label_value.clone();
                }
                "itemFieldValuesPage2" => {
                    body["data"]["node"]["fieldValues"]["nodes"] =
                        json!([unfielded_label_value.clone()]);
                }
                _ => {}
            }),
        ),
        (
            "a Status move without an id repeated in place of the reopening",
            Box::new(|key: &str, body: &mut Value| match key {
                "timelineBatch1" => {
                    batch_issue(body, "I_reopen")["timelineItems"]["nodes"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("id");
                }
                "issueTimelinePage2" => {
                    let batch = &project_fixture()["responses"]["timelineBatch1"];
                    let mut first_move = batch["data"]["nodes"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|n| n["id"] == "I_reopen")
                        .unwrap()["timelineItems"]["nodes"][0]
                        .clone();
                    first_move.as_object_mut().unwrap().remove("id");
                    body["data"]["node"]["timelineItems"]["nodes"][0] = first_move;
                }
                _ => {}
            }),
        ),
        (
            "an item without an id",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    body["data"]["organization"]["projectV2"]["items"]["nodes"][0]
                        .as_object_mut()
                        .unwrap()
                        .remove("id");
                }
            }),
        ),
        (
            "a field value without its typename repeated in place of Status",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemFieldValuesPage2" {
                    body["data"]["node"]["fieldValues"]["nodes"] = json!([{
                        "name": "High",
                        "field": { "id": "PVTSSF_prio" }
                    }]);
                }
            }),
        ),
    ];
    let mut outcomes = Vec::new();
    let mut refusals = Vec::new();
    for (what, edit) in cases {
        outcomes.push((what, read_with(|k, b| edit(k, b)).await.err()));
        refusals.push((what, Some(GithubFailure::InconsistentInventory)));
    }
    assert_eq!(outcomes, refusals);
}

// GitHub holds one value per field per item, so a card with two text columns carries two text
// values told apart by their fields, and a value kind added after the query was written
// arrives as its typename alone: neither is a repeat.
#[tokio::test]
async fn an_item_carrying_field_values_of_several_kinds_and_an_unknown_one_still_loads() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_addtime")["fieldValues"] = json!({
                "totalCount": 7,
                "pageInfo": { "hasNextPage": false, "endCursor": "VALUES_PVTI_addtime" },
                "nodes": [
                    { "__typename": "ProjectV2ItemFieldTextValue", "field": { "id": "PVTF_title" } },
                    { "__typename": "ProjectV2ItemFieldTextValue", "field": { "id": "PVTF_notes" } },
                    { "__typename": "ProjectV2ItemFieldLabelValue", "field": { "id": "PVTF_labels" } },
                    { "__typename": "ProjectV2ItemFieldUserValue", "field": { "id": "PVTF_assignees" } },
                    { "__typename": "ProjectV2ItemFieldRepositoryValue", "field": { "id": "PVTF_repo" } },
                    { "__typename": "ProjectV2ItemFieldFutureValue" },
                    {
                        "__typename": "ProjectV2ItemFieldSingleSelectValue",
                        "name": "Ready",
                        "field": { "id": "PVTSSF_status" }
                    }
                ]
            });
        }
    })
    .await
    .expect("the Project loads");
    assert_eq!(item(&read, "PVTI_addtime").status.as_deref(), Some("Ready"));
}

#[tokio::test]
async fn an_error_inside_a_two_hundred_stops_the_load_and_keeps_nothing() {
    let fixture = project_fixture();
    // A primary limit: the load stops where it is and reports when the budget resets.
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[3] = json_response_with_header(
        200,
        "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1758000000",
        &json!({ "data": null, "errors": [{ "type": "RATE_LIMITED", "message": "API rate limit exceeded" }] }),
    );
    let server = queued_http_server(answers);
    let state = connected_session();
    let (read, _) = fetch_project(&server.base, &state).await;
    assert_eq!(
        read.err(),
        Some(GithubFailure::RateLimited {
            reset: Some(1758000000),
            retry: None
        })
    );
    assert_eq!(
        server.raw_requests().len(),
        4,
        "no retry loop and no second try at the same page"
    );

    // Partial data beside an error is the dangerous one: those items ARE the first page.
    let mut answers = project_answers(&fixture, |_, _| {});
    let mut partial = fixture["responses"]["itemsPage1"].clone();
    partial["errors"] =
        json!([{ "type": "SERVICE_UNAVAILABLE", "path": ["organization", "projectV2", "items"] }]);
    answers[3] = json_response(200, &partial);
    let server = queued_http_server(answers);
    let (read, _) = fetch_project(&server.base, &state).await;
    assert_eq!(
        read.err(),
        Some(GithubFailure::QueryError),
        "half an inventory is never handed on as a dashboard"
    );
    assert_eq!(server.raw_requests().len(), 4);
}

#[tokio::test]
async fn a_project_the_app_cannot_see_names_the_installation_and_access_checks() {
    let fixture = project_fixture();
    let refusals = [
        json!({ "data": { "organization": null } }),
        json!({ "data": { "organization": { "projectV2": null } } }),
        json!({ "data": null, "errors": [{ "type": "FORBIDDEN", "path": ["organization", "projectV2"] }] }),
        json!({ "data": null, "errors": [{ "type": "NOT_FOUND", "path": ["organization"] }] }),
    ];
    for refusal in refusals {
        let mut answers = project_answers(&fixture, |_, _| {});
        answers[0] = json_response(200, &refusal);
        let server = queued_http_server(answers);
        let state = connected_session();
        let (read, _) = fetch_project(&server.base, &state).await;
        assert_eq!(
            read.err(),
            Some(GithubFailure::ProjectUnreadable),
            "{refusal} is a Project this app cannot read"
        );
        assert_eq!(
            server.raw_requests().len(),
            1,
            "nothing else is asked for once the Project itself is refused"
        );
    }
}

#[tokio::test]
async fn a_pull_without_a_live_credential_asks_nothing() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let state = GithubSession::default();
    let (read, progress) = fetch_project(&server.base, &state).await;
    assert_eq!(read.err(), Some(GithubFailure::NotConnected));
    assert!(progress.is_empty());

    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now(),
        refresh: String::new(),
    });
    let (read, _) = fetch_project(&server.base, &state).await;
    assert_eq!(read.err(), Some(GithubFailure::AuthExpired));
    assert!(
        lock_field(&state.cell).current.is_none(),
        "the lapsed credential is dropped, not spent"
    );

    // A reference that is not an organisation Project board never reaches a request either.
    let state = connected_session();
    let personal = project_fetch_impl(
        &client(),
        &server.base,
        &state,
        "https://github.com/users/example-user/projects/2",
        &|_| {},
    )
    .await;
    assert_eq!(personal.err(), Some(GithubFailure::PersonalProject));
    assert!(server.raw_requests().is_empty());
}

// GitHub answering 401 means the credential itself is dead, so the pull ends in the refusal
// and the session stops offering a token GitHub has already refused.
#[tokio::test]
async fn a_project_read_refused_as_revoked_drops_the_credential() {
    let server = queued_http_server(vec![json_response(
        401,
        &json!({ "message": "Bad credentials" }),
    )]);
    let state = connected_session();
    let (read, _) = fetch_project(&server.base, &state).await;
    assert_eq!(read.err(), Some(GithubFailure::AuthRevoked));
    assert!(
        lock_field(&state.cell).current.is_none(),
        "a credential GitHub refused is not still held after the pull"
    );
}

// The long half of the same fence: a pull walks fields, items and a detail read per item, so
// minutes can pass in which the user disconnects and signs in again. A refusal that arrives
// then speaks for a credential nobody holds any more, and must leave the newer one alone.
#[test]
fn a_project_read_refused_as_revoked_keeps_a_credential_installed_since_the_pull_began() {
    let state = GithubSession::default();
    let session = |login: &str| Session {
        token: TOKEN.into(),
        login: login.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: String::new(),
    };
    commit_if_current(&mut lock_field(&state.cell), 0, session(LOGIN)).unwrap();
    let stale = lock_field(&state.cell).epoch;
    disconnect_impl(&state, None);
    let epoch = lock_field(&state.cell).epoch;
    commit_if_current(&mut lock_field(&state.cell), epoch, session("hubot")).unwrap();
    let r = settle_project_fetch::<GithubProjectRead>(
        &state,
        stale,
        TOKEN,
        Err(GithubFailure::AuthRevoked),
    );
    assert_eq!(r.err(), Some(GithubFailure::AuthRevoked));
    assert_eq!(
        lock_field(&state.cell)
            .current
            .as_ref()
            .map(|s| s.login.as_str()),
        Some("hubot"),
        "the credential installed since the pull began survives the stale refusal"
    );
}

#[tokio::test]
async fn a_cancel_while_github_answers_returns_no_dataset() {
    let fixture = project_fixture();
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(3));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    cancel_project_pull(&state);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Cancelled));
    assert_eq!(
        server.raw_requests().len(),
        4,
        "the page the cancel interrupted is the last one asked for"
    );
}

#[tokio::test]
async fn a_cancel_after_the_last_answer_still_returns_no_dataset() {
    let fixture = project_fixture();
    let last = ANSWER_ORDER.len() - 1;
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(last));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    cancel_project_pull(&state);
    server.release();
    assert_eq!(
        pull.await.unwrap().err(),
        Some(GithubFailure::Cancelled),
        "a complete inventory the user cancelled for is still no dashboard"
    );
    assert_eq!(server.raw_requests().len(), 24);
}

// A cancel landing while a CI evidence read is in flight stops the load there: the evidence
// is never a verdict of its own for a load nobody is waiting for.
#[tokio::test]
async fn a_cancel_during_the_ci_reads_returns_no_dataset() {
    let fixture = project_fixture();
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(12));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    cancel_project_pull(&state);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Cancelled));
    assert_eq!(
        server.raw_requests().len(),
        13,
        "the read the cancel interrupted is the last one asked for"
    );
}

// The installations answer a cancel lands on is lost to the network, which costs only the
// permission list, so the merged stage's own last guard is what refuses it: no merged answer,
// and no CI read left owed.
#[tokio::test]
async fn a_cancel_during_the_merged_stage_returns_no_merged_answer_and_owes_no_ci() {
    let fixture = project_fixture();
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[INSTALLATIONS_ANSWER] = String::new();
    let server = serve_in_order(answers, Some(INSTALLATIONS_ANSWER));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    cancel_project_pull(&state);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Cancelled));
    assert_eq!(
        server.raw_requests().len(),
        INSTALLATIONS_ANSWER + 1,
        "the installations read the cancel interrupted is the last one asked for"
    );
    assert!(
        lock_field(&state.project_ci_pending).is_none(),
        "a cancelled merged stage leaves no CI read owed"
    );
}

// The same for the CI stage: its last evidence read is lost to the network after a cancel, so
// its own last guard refuses the answer and nothing is left owed for github_ci_retry.
#[tokio::test]
async fn a_cancel_during_the_ci_stage_returns_no_ci_answer_and_owes_no_retry() {
    let fixture = project_fixture();
    let last = ANSWER_ORDER.len() - 1;
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[last] = String::new();
    let server = serve_in_order(answers, Some(last));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    cancel_project_pull(&state);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Cancelled));
    assert_eq!(server.raw_requests().len(), ANSWER_ORDER.len());
    assert_eq!(
        pending_ids(&state),
        None,
        "a cancelled CI stage leaves nothing for the retry"
    );
}

// The guard reads the held session's own deadline, so a token that lapses while GitHub answers
// ends the read, and the sign-in stays for the next read to renew.
#[tokio::test]
async fn a_token_that_lapses_mid_read_ends_auth_lapsed_and_keeps_the_sign_in() {
    let fixture = project_fixture();
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(3));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    lock_field(&state.cell).current.as_mut().unwrap().expires_at =
        SystemTime::now() - Duration::from_secs(1);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::AuthLapsed));
    assert_eq!(
        server.raw_requests().len(),
        4,
        "the page the lapse interrupted is the last one asked for"
    );
    assert_eq!(
        lock_field(&state.cell)
            .current
            .as_ref()
            .map(|s| (s.token.as_str(), s.login.as_str())),
        Some((TOKEN, LOGIN)),
        "the lapsed sign-in is kept"
    );
}

#[tokio::test]
async fn a_newer_pull_supersedes_the_one_in_flight() {
    let fixture = project_fixture();
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(3));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    // What a second load does first: the older one must never revive after it.
    start_project_pull(&state);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Superseded));
}

#[tokio::test]
async fn a_disconnect_during_the_load_returns_no_dataset() {
    let fixture = project_fixture();
    let server = serve_in_order(project_answers(&fixture, |_, _| {}), Some(3));
    let state = std::sync::Arc::new(connected_session());
    let pulling = std::sync::Arc::clone(&state);
    let base = server.base.clone();
    let pull = tokio::spawn(async move { fetch_project(&base, &pulling).await.0 });
    server.wait_received().await;
    disconnect_impl(&state, None);
    server.release();
    assert_eq!(pull.await.unwrap().err(), Some(GithubFailure::Cancelled));
    assert!(lock_field(&state.cell).current.is_none());
}

#[tokio::test]
async fn the_project_log_line_carries_counts_and_kinds_only() {
    let fixture = project_fixture();
    let capture = ThreadLogCapture::start();
    let server = queued_http_server(project_answers(&fixture, |key, body| {
        if key == "installations" {
            *body = installations_body(&[
                ("withheld-checks-org", json!({ "actions": "read" })),
                ("withheld-actions-org", json!({ "checks": "read" })),
            ]);
        }
    }));
    let state = connected_session();
    let read = fetch_project(&server.base, &state).await.0;
    for (event, detail) in [
        ("github project fetch", staged_core_detail(&read)),
        ("github project merged fetch", staged_merged_detail(&read)),
        ("github project ci fetch", staged_ci_detail(&read)),
    ] {
        log::info!("{}", event_line(event, &detail));
    }
    let refused = project_fetch_impl(
        &client(),
        &server.base,
        &state,
        "https://github.com/users/example-user/projects/2",
        &|_| {},
    )
    .await;
    log::info!(
        "{}",
        event_line("github project fetch", &project_detail(&refused))
    );
    let mut answers = project_answers(&fixture, |_, _| {});
    answers[10] = json_response(403, &json!({ "message": "refused" }));
    let unreadable = fetch_project(&queued_http_server(answers).base, &state)
        .await
        .0;
    for (event, detail) in [
        ("github project fetch", staged_core_detail(&unreadable)),
        (
            "github project merged fetch",
            staged_merged_detail(&unreadable),
        ),
    ] {
        log::info!("{}", event_line(event, &detail));
    }
    assert!(
        unreadable
            .as_ref()
            .is_ok_and(|read| read.ci_detail.is_none()),
        "with the permissions unreadable nothing is routed, so no CI stage runs"
    );
    // A retry that runs out again after settling PR_81.
    let owing = connected_session();
    read_until_exhausted(&owing, None).await;
    let mut answers = retry_answers(&fixture, PR81_ANSWER);
    answers.truncate(4);
    answers.push(rate_limited(RESET_S + 3600));
    let retry = retry_with(&queued_http_server(answers).base, &owing, None)
        .await
        .0;
    log::info!(
        "{}",
        event_line("github ci retry", &ci_retry_detail(&retry))
    );
    assert!(read.is_ok() && refused.is_err() && unreadable.is_ok() && retry.is_ok());
    let lines = capture
        .lines()
        .into_iter()
        .filter(|l| !l.starts_with("github read:"))
        .collect::<Vec<_>>();
    assert_eq!(lines.len(), 7, "every outcome logged: {lines:?}");
    assert!(
        lines[6].contains(
            "ok updates=3 checks_missing=0 actions_missing=0 statuses_missing=0 \
                 ci_counted=1 ci_nochecks=0 ci_incomplete=0 ci_forcepushednoactions=0 \
                 ci_forcepushedotherreporter=0 ci_capped=0 ci_unreadable=0 \
                 ci_budgetexhausted=2 ci_cached=0"
        ),
        "the retry is logged by count: {}",
        lines[6]
    );
    assert!(
        has_tokens(&lines[4], "items=20")
            && lines[5].contains("ci_permissions_unreadable=forbidden"),
        "an unreadable permission list is logged by its kind: {}",
        lines[5]
    );
    assert!(
        has_tokens(&lines[0], "items=20")
            && has_tokens(&lines[0], "status_events=32")
            && has_tokens(&lines[0], "unrecorded_status=2")
            && has_tokens(&lines[0], "foreign_project_events=2")
            && has_tokens(&lines[0], "unreadable_closing_prs=1"),
        "the core counts its inventory: {}",
        lines[0]
    );
    for core in [&lines[0], &lines[4]] {
        for evidence in ["reverts=", "revert_refs", "_missing=", "ci_"] {
            assert!(
                !core.contains(evidence),
                "the core holds no {evidence} evidence, so its line names none: {core}"
            );
        }
    }
    assert!(
        has_tokens(&lines[1], "reverts=3")
            && has_tokens(&lines[1], "unreadable_revert_refs=0")
            && has_tokens(&lines[1], "revert_refs_capped=0")
            && has_tokens(&lines[1], "checks_missing=1")
            && has_tokens(&lines[1], "actions_missing=1")
            && has_tokens(&lines[1], "statuses_missing=2")
            && has_tokens(&lines[1], "ci_route_actions=4 ci_route_fallback=0"),
        "the merged stage counts reverts, permissions and routes: {}",
        lines[1]
    );
    assert!(
        lines[2].contains(
            "ci_counted=3 ci_nochecks=1 ci_incomplete=0 ci_forcepushednoactions=0 \
                 ci_forcepushedotherreporter=0 ci_capped=0 ci_unreadable=0 \
                 ci_budgetexhausted=0"
        ) && has_tokens(&lines[2], "ci_cached=0"),
        "the CI stage counts verdicts by kind: {}",
        lines[2]
    );
    assert!(
        has_tokens(&lines[5], "ci_route_actions=0 ci_route_fallback=0"),
        "with the permissions unreadable no CI evidence is read: {}",
        lines[5]
    );
    assert!(
        lines[3].contains("personal-project:move-to-organisation"),
        "the outcome kind: {}",
        lines[3]
    );
    for line in &lines {
        for secret in [
            TOKEN,
            LOGIN,
            "Ship the connector",
            "flowgauge-labs",
            "example-user",
            "github.com",
            // What the cross-references said: the revert titles and a mention's title.
            "Revert",
            "SENTINEL_PRIVATE_TITLE",
            "Back out the restore change",
            // The accounts whose installations withhold a grant.
            "withheld-checks-org",
            "withheld-actions-org",
            // What the CI evidence reads carried: branches, commits, run and check-suite
            // identities, check-run names and output, run titles and actors.
            "job/",
            "73a0000",
            "81a0000",
            "110a000",
            "9731",
            "9811",
            "9813",
            "9823",
            "9911",
            "SENTINEL_",
            "sentinel-",
            // The board's own content: the Project title and every Status option name.
            "Delivery",
            "Ready",
            "Building",
            "Review",
            "Shipped",
            "Done (old)",
            // Which pull requests a retry settled, and when the budget comes back.
            "PR_",
            "2025-09-16",
        ] {
            assert!(!line.contains(secret), "log line carries {secret}: {line}");
        }
    }
}

// ---- T12: Status history, closing pull requests and the budget -----------------------

#[tokio::test]
async fn status_moves_on_another_project_are_dropped_and_counted() {
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    let foreign = item(&read, "PVTI_foreign");
    assert_eq!(
        event_statuses(foreign),
        vec![("", "Ready"), ("Ready", "Building")],
        "only this Project's moves are kept, in the timeline's order"
    );
    assert_eq!(
        foreign.issue.as_ref().unwrap().foreign_project_events,
        2,
        "the PVT_other move and the move on a Project this sign-in cannot read"
    );
    assert_eq!(read.foreign_project_events, 2);
}

fn membership(item: &ProjectItem) -> Vec<(&'static str, &str)> {
    item.issue
        .as_ref()
        .unwrap()
        .membership_events
        .iter()
        .map(|e| (e.kind, e.created_at.as_str()))
        .collect()
}

#[tokio::test]
async fn this_projects_removals_and_adds_come_through_and_anothers_are_dropped() {
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    let rejoined = item(&read, "PVTI_rejoined");
    assert_eq!(
        membership(rejoined),
        vec![
            ("removed", "2026-07-03T09:00:00Z"),
            ("added", "2026-08-08T09:00:00Z")
        ],
        "the PVT_other removal is dropped"
    );
    assert_eq!(
        rejoined.issue.as_ref().unwrap().foreign_project_events,
        0,
        "and is not counted as a Status move"
    );
    assert_eq!(read.foreign_project_events, 2);

    // A membership event on a Project this sign-in cannot see is tolerated like a Status
    // move's: its project is null with FORBIDDEN at that path, and it is dropped.
    let unseen = read_with(|key, body| {
        if key == "timelineBatch1" {
            batch_issue(body, "I_rejoined")["timelineItems"]["nodes"][2]["project"] = Value::Null;
            body["errors"].as_array_mut().unwrap().push(json!({
                "type": "FORBIDDEN",
                "path": ["nodes", 7, "timelineItems", "nodes", 2, "project"],
                "message": "Resource not accessible by integration",
            }));
        }
    })
    .await
    .expect("the Project loads");
    assert_eq!(
        membership(item(&unseen, "PVTI_rejoined")),
        membership(rejoined)
    );

    type EventEdit = fn(&mut Value);
    let on_event = |f: EventEdit| {
        move |key: &str, body: &mut Value| {
            if key == "timelineBatch1" {
                f(&mut batch_issue(body, "I_rejoined")["timelineItems"]["nodes"][1]);
            }
        }
    };
    let hostile: Vec<(&str, EventEdit)> = vec![
        ("a removal with no createdAt", |e| {
            e.as_object_mut().unwrap().remove("createdAt");
        }),
        ("a removal whose createdAt is not an instant", |e| {
            e["createdAt"] = json!("2026-07-03");
        }),
        ("a removal with no project", |e| {
            e.as_object_mut().unwrap().remove("project");
        }),
        ("an event of a type the read never asked for", |e| {
            e["__typename"] = json!("ConvertedToDiscussionEvent");
        }),
    ];
    for (what, f) in hostile {
        assert_eq!(
            read_with(on_event(f)).await.err(),
            Some(GithubFailure::BadPage),
            "{what}"
        );
    }
}

#[tokio::test]
async fn a_refusal_outside_the_tolerated_shapes_still_fails_the_read() {
    let error = |kind: &str, path: Value| json!({ "type": kind, "path": path, "message": "…" });
    // I_foreign: its item is the seventh on the second items page, its issue the sixth in the
    // timeline batch.
    let content = |tail: Value| {
        let mut path = json!(["organization", "projectV2", "items", "nodes", 6, "content"]);
        path.as_array_mut()
            .unwrap()
            .extend(tail.as_array().unwrap().iter().cloned());
        path
    };
    let event = |tail: Value| {
        let mut path = json!(["nodes", 5, "timelineItems", "nodes"]);
        path.as_array_mut()
            .unwrap()
            .extend(tail.as_array().unwrap().iter().cloned());
        path
    };
    // PR_73: the first pull request in the cross-reference batch, its first source readable.
    let reference = |tail: Value| {
        let mut path = json!(["nodes", 0, "crossRefs"]);
        path.as_array_mut()
            .unwrap()
            .extend(tail.as_array().unwrap().iter().cloned());
        path
    };
    let cases: Vec<(&str, &str, Value, GithubFailure)> = vec![
        (
            "FORBIDDEN on the issue's repository",
            "itemsPage2",
            error("FORBIDDEN", content(json!(["repository"]))),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "FORBIDDEN on the event itself, not its project",
            "timelineBatch1",
            error("FORBIDDEN", event(json!([2]))),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "NOT_FOUND where only FORBIDDEN is tolerated",
            "timelineBatch1",
            error("NOT_FOUND", event(json!([2, "project"]))),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "FORBIDDEN at an event whose project was readable",
            "timelineBatch1",
            error("FORBIDDEN", event(json!([1, "project"]))),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "a service error beside the tolerated ones",
            "itemsPage2",
            error(
                "SERVICE_UNAVAILABLE",
                content(json!(["closedByPullRequestsReferences"])),
            ),
            GithubFailure::QueryError,
        ),
        (
            "FORBIDDEN on a closing pull request's whole reference list",
            "revertBatch1",
            error("FORBIDDEN", reference(json!([]))),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "FORBIDDEN at a reference whose source was readable",
            "revertBatch1",
            error("FORBIDDEN", reference(json!(["nodes", 0, "source"]))),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "a service error at a reference's source",
            "revertBatch1",
            error(
                "SERVICE_UNAVAILABLE",
                reference(json!(["nodes", 0, "source"])),
            ),
            GithubFailure::QueryError,
        ),
        (
            "FORBIDDEN at a head repository that was readable",
            "revertBatch1",
            error("FORBIDDEN", json!(["nodes", 0, "headRepository"])),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "FORBIDDEN below a head repository",
            "revertBatch1",
            error(
                "FORBIDDEN",
                json!(["nodes", 0, "headRepository", "nameWithOwner"]),
            ),
            GithubFailure::ProjectUnreadable,
        ),
        (
            "a service error at a head repository",
            "revertBatch1",
            error("SERVICE_UNAVAILABLE", json!(["nodes", 0, "headRepository"])),
            GithubFailure::QueryError,
        ),
    ];
    for (what, answer, extra, expected) in cases {
        let read = read_with(move |key, body| {
            if key == answer {
                let errors = body
                    .as_object_mut()
                    .unwrap()
                    .entry("errors")
                    .or_insert_with(|| json!([]));
                errors.as_array_mut().unwrap().push(extra.clone());
            }
        })
        .await;
        assert_eq!(read.err(), Some(expected), "{what}");
    }
    // The fixture's tolerated FORBIDDEN, moved from the event's project to its status: the
    // project stays null, but the error no longer names it.
    let read = read_with(|key, body| {
        if key == "timelineBatch1" {
            let path = body["errors"][0]["path"].as_array_mut().unwrap();
            assert_eq!(path.last(), Some(&json!("project")));
            *path.last_mut().unwrap() = json!("status");
        }
    })
    .await;
    assert_eq!(
        read.err(),
        Some(GithubFailure::ProjectUnreadable),
        "FORBIDDEN at another leaf of an event whose project is null"
    );
}

// A head repository this sign-in cannot read arrives null with FORBIDDEN or NOT_FOUND at its
// path: that pull request's CI evidence is unreadable and asks nothing, and its reverts and
// the rest of the read stay whole. The same null with no error beside it is a deleted head
// repository, read as usual.
#[tokio::test]
async fn a_head_repository_refused_in_the_batch_leaves_only_that_pull_requests_ci_unreadable() {
    let fixture = project_fixture();
    for kind in ["FORBIDDEN", "NOT_FOUND"] {
        let server = queued_http_server(project_answers(&fixture, |key, body| {
            if key == "revertBatch1" {
                batch_pull(body, "PR_110")["headRepository"] = Value::Null;
                body.as_object_mut()
                    .unwrap()
                    .entry("errors")
                    .or_insert_with(|| json!([]))
                    .as_array_mut()
                    .unwrap()
                    .push(json!({
                        "type": kind,
                        "path": ["nodes", 3, "headRepository"],
                        "message": "…"
                    }));
            }
        }));
        let read = fetch_project(&server.base, &connected_session())
            .await
            .0
            .unwrap_or_else(|e| panic!("{kind}: the Project loads, not {e}"));
        let mut expected = expected_read(&fixture);
        review_mut(&mut expected, "PR_110")["ci"] = ci_kind("unreadable");
        assert_eq!(serde_json::to_value(&read).unwrap(), expected, "{kind}");
        assert_eq!(
            server.raw_requests().len(),
            PR110_ANSWER,
            "{kind}: nothing is asked for PR_110"
        );
    }

    let (read, requests) = read_pr110(
        &on_pr110(|pr| pr["headRepository"] = Value::Null),
        vec![ok(&runs(vec![])), no_check_runs(), no_statuses()],
    )
    .await;
    assert_eq!(
        ci_of(&read.expect("the Project loads"), "PR_110"),
        ci_kind("nochecks"),
        "a deleted head repository"
    );
    assert_eq!(
        requests,
        vec![
            runs_line(true, 1),
            check_runs_line(REPO, OID_110, 1),
            statuses_line(REPO, OID_110, 1)
        ]
    );
}

// GitHub counts a closing pull request in a repository this sign-in cannot read and hides it,
// with no error beside it. One read holds all three shapes, each on its own issue.
#[tokio::test]
async fn a_closing_pull_request_hidden_with_no_error_leaves_only_that_issue_unreadable() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            // A null entry with no error.
            body["errors"].as_array_mut().unwrap().remove(0);
            // An entry left out and still counted.
            let open =
                &mut page2_item(body, "PVTI_open")["content"]["closedByPullRequestsReferences"];
            open["totalCount"] = json!(1);
            open["nodes"] = json!([]);
            // One of several left out.
            page2_item(body, "PVTI_duplicate")["content"]["closedByPullRequestsReferences"]
                ["nodes"]
                .as_array_mut()
                .unwrap()
                .remove(0);
        }
    })
    .await
    .expect("the Project loads");
    let mut expected = expected_read(&project_fixture());
    for item in expected["items"].as_array_mut().unwrap() {
        if item["id"] == "PVTI_open" || item["id"] == "PVTI_duplicate" {
            item["issue"]["closingPrs"] = Value::Null;
        }
    }
    expected["unreadableClosingPrs"] = json!(3);
    expected["closingPrsCapped"] = json!(0);
    assert_eq!(serde_json::to_value(&read).unwrap(), expected);
}

#[tokio::test]
async fn a_null_project_or_a_malformed_closing_connection_is_a_bad_page() {
    let cases: Vec<(&str, AnswerEdit)> = vec![
        (
            "an event's null project with no error beside it",
            Box::new(|key: &str, body: &mut Value| {
                if key == "timelineBatch1" {
                    body["errors"].as_array_mut().unwrap().remove(0);
                }
            }),
        ),
        (
            "more closing pull requests than GitHub counted",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    page2_item(body, "PVTI_reopen")["content"]["closedByPullRequestsReferences"]
                        ["totalCount"] = json!(0);
                }
            }),
        ),
        (
            "a null closing-pull-request connection with no error beside it",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    page2_item(body, "PVTI_open")["content"]["closedByPullRequestsReferences"] =
                        Value::Null;
                }
            }),
        ),
    ];
    for (what, edit) in cases {
        assert_eq!(
            read_with(|k, b| edit(k, b)).await.err(),
            Some(GithubFailure::BadPage),
            "{what}"
        );
    }
}

#[tokio::test]
async fn a_malformed_status_move_or_item_date_is_a_bad_page() {
    type Hostile = Box<dyn Fn(&mut Value)>;
    let on_event = |f: Hostile| -> AnswerEdit {
        Box::new(move |key: &str, body: &mut Value| {
            if key == "timelineBatch1" {
                f(&mut batch_issue(body, "I_open")["timelineItems"]["nodes"][1]);
            }
        })
    };
    let remove = |field: &'static str| -> Hostile {
        Box::new(move |e: &mut Value| {
            e.as_object_mut().unwrap().remove(field);
        })
    };
    let set = |field: &'static str, to: Value| -> Hostile {
        Box::new(move |e: &mut Value| e[field] = to.clone())
    };
    let cases: Vec<(&str, AnswerEdit)> = vec![
        ("an event with no createdAt", on_event(remove("createdAt"))),
        (
            "a numeric createdAt",
            on_event(set("createdAt", json!(1754384400))),
        ),
        (
            "a createdAt that is not an instant",
            on_event(set("createdAt", json!("2026-08-05"))),
        ),
        (
            "an event with no previousStatus",
            on_event(remove("previousStatus")),
        ),
        (
            "a null previousStatus",
            on_event(set("previousStatus", Value::Null)),
        ),
        ("an event with no status", on_event(remove("status"))),
        ("a numeric status", on_event(set("status", json!(2)))),
        (
            "an event with no wasAutomated",
            on_event(remove("wasAutomated")),
        ),
        (
            "a string wasAutomated",
            on_event(set("wasAutomated", json!("false"))),
        ),
        (
            "an item with no createdAt",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    page2_item(body, "PVTI_d")
                        .as_object_mut()
                        .unwrap()
                        .remove("createdAt");
                }
            }),
        ),
        (
            "an item createdAt that is not an instant",
            Box::new(|key: &str, body: &mut Value| {
                if key == "itemsPage2" {
                    page2_item(body, "PVTI_d")["createdAt"] = json!("2026-07-09 10:00");
                }
            }),
        ),
    ];
    for (what, edit) in cases {
        assert_eq!(
            read_with(|k, b| edit(k, b)).await.err(),
            Some(GithubFailure::BadPage),
            "{what}"
        );
    }
}

// A disagreeing last move recorded before the read began is a move GitHub's timeline omitted,
// not a card moving under the read: the card is flagged and the board loads.
#[tokio::test]
async fn a_status_that_disagrees_with_the_last_move_is_flagged_when_that_move_predates_the_read() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["fieldValues"]["nodes"][0]["name"] = json!("Ready");
        }
    })
    .await
    .expect("the Project loads");
    let open = item(&read, "PVTI_open");
    assert_eq!(open.status.as_deref(), Some("Ready"));
    assert!(open.unrecorded_status && !open.renamed_tail);
    assert_eq!(
        read.items.iter().filter(|i| i.unrecorded_status).count(),
        3,
        "it, PVTI_unrecorded and PVTI_unrecorded_open"
    );
}

// A card moved while the read ran pairs one moment's Status with another moment's history.
#[tokio::test]
async fn a_disagreeing_move_recorded_after_the_read_began_stops_the_load() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["fieldValues"]["nodes"][0]["name"] = json!("Ready");
        }
        if key == "timelineBatch1" {
            batch_issue(body, "I_open")["timelineItems"]["nodes"][1]["createdAt"] =
                json!("2999-01-01T00:00:00Z");
        }
    })
    .await;
    assert_eq!(read.err(), Some(GithubFailure::InconsistentInventory));
}

#[test]
fn the_tail_agrees_is_renamed_is_unrecorded_or_stops_the_read() {
    let field = StatusField {
        id: "PVTSSF_status".into(),
        name: "Status".into(),
        options: ["Ready", "Building"]
            .map(|n| StatusOption {
                id: n.into(),
                name: n.into(),
            })
            .into(),
    };
    let started = "2026-08-20T09:00:00Z";
    let before = "2026-08-20T08:59:59Z";
    let added = "2026-08-01T09:00:00Z";
    let moved = |at: &str, to: &str| {
        vec![StatusEvent {
            created_at: at.into(),
            previous_status: "Ready".into(),
            status: to.into(),
            was_automated: false,
        }]
    };
    let state = |current: Option<&str>, events: &[StatusEvent]| {
        tail_state(&field, current, added, started, events)
    };
    let unrecorded = |r: Result<Tail, GithubFailure>| matches!(r, Ok(Tail::Unrecorded));
    let refused =
        |r: Result<Tail, GithubFailure>| r.err() == Some(GithubFailure::InconsistentInventory);
    assert!(
        refused(state(Some("Ready"), &moved(started, "Building"))),
        "a disagreeing move exactly at the read's start"
    );
    assert!(
        unrecorded(state(Some("Ready"), &moved(before, "Building"))),
        "a disagreeing move one second before it"
    );
    assert!(matches!(
        state(Some("Building"), &moved(started, "Building")),
        Ok(Tail::Agrees)
    ));
    for at in [before, started, "2999-01-01T00:00:00Z"] {
        assert!(
            matches!(
                state(Some("Ready"), &moved(at, "Done (old)")),
                Ok(Tail::Renamed)
            ),
            "a retired name at {at}"
        );
    }
    assert!(matches!(state(None, &moved(started, "")), Ok(Tail::Agrees)));
    assert!(
        unrecorded(state(Some("Ready"), &moved(before, ""))),
        "a clear before the read while the card holds a Status"
    );
    assert!(
        refused(state(Some("Ready"), &moved(started, ""))),
        "a clear at the read's start while the card holds a Status"
    );
    assert!(
        matches!(
            state(Some("Ready"), &moved("2026-07-01T09:00:00Z", "Building")),
            Ok(Tail::Agrees)
        ),
        "no move since the card joined"
    );
}

// An item on the second items page whose Status column is empty.
fn clear_status(body: &mut Value, id: &str) {
    page2_item(body, id)["fieldValues"] = json!({
        "totalCount": 0,
        "pageInfo": { "hasNextPage": false, "endCursor": null },
        "nodes": []
    });
}

// An empty Status after a history that ends in a column, that move recorded before the read
// began, is a clear GitHub's timeline omitted.
#[tokio::test]
async fn an_empty_status_after_a_move_to_a_current_option_is_flagged() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            clear_status(body, "PVTI_open");
        }
    })
    .await
    .expect("the Project loads");
    let open = item(&read, "PVTI_open");
    assert_eq!((open.status.clone(), open.unrecorded_status), (None, true));
}

#[tokio::test]
async fn an_empty_status_agrees_with_a_clear_a_retired_name_or_no_move() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            clear_status(body, "PVTI_open");
            clear_status(body, "PVTI_renamed");
            clear_status(body, "PVTI_rejoined");
        }
        if key == "timelineBatch1" {
            batch_issue(body, "I_open")["timelineItems"]["nodes"][1]["status"] = json!("");
        }
    })
    .await
    .expect("the Project loads");
    let flags = |id: &str| {
        let i = item(&read, id);
        (i.status.clone(), i.renamed_tail)
    };
    assert_eq!(
        flags("PVTI_open"),
        (None, false),
        "a last move to a blank Status"
    );
    assert_eq!(
        flags("PVTI_renamed"),
        (None, true),
        "a last move to a retired name is flagged, not refused"
    );
    assert_eq!(
        flags("PVTI_rejoined"),
        (None, false),
        "no move since it joined"
    );
}

#[tokio::test]
async fn a_rejoined_card_and_a_renamed_tail_read_without_tripping_the_fence() {
    let read = read_with(|_, _| {}).await.expect("the Project loads");
    let rejoined = item(&read, "PVTI_rejoined");
    assert_eq!(rejoined.status.as_deref(), Some("Ready"));
    assert_eq!(
        event_statuses(rejoined),
        vec![("Ready", "Building")],
        "its one move predates the card's return and does not fence its Status"
    );
    assert!(!rejoined.renamed_tail);

    let renamed = item(&read, "PVTI_renamed");
    assert_eq!(renamed.status.as_deref(), Some("Shipped"));
    assert!(
        renamed.renamed_tail,
        "a last move to a name the board no longer offers is flagged, not refused"
    );
    assert_eq!(
        read.items.iter().filter(|i| i.renamed_tail).count(),
        1,
        "and no other card is"
    );
    assert_eq!(
        read.items.iter().filter(|i| i.unrecorded_status).count(),
        2,
        "PVTI_unrecorded and PVTI_unrecorded_open alone have no record of their current Status"
    );
}

#[tokio::test]
async fn blocked_label_events_are_paged_without_new_endpoints() {
    let fixture = project_fixture();
    let server = queued_http_server(project_answers(&fixture, |_, _| {}));
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    let read = read.expect("label events share the existing timeline walk");
    let issue = item(&read, "PVTI_reopen").issue.as_ref().unwrap();
    assert_eq!(
        serde_json::to_value(issue).unwrap()["labelEvents"],
        fixture["expected"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == "PVTI_reopen")
            .unwrap()["issue"]["labelEvents"]
    );
    assert_eq!(event_statuses(item(&read, "PVTI_reopen")).len(), 4);
    let requests = lock_field(&server.requests);
    assert_eq!(requests.len(), ANSWER_ORDER.len());
    for index in [5, 8] {
        let request = &requests[index];
        assert!(request.starts_with("POST /graphql HTTP/1.1"));
        assert!(request
            .to_ascii_lowercase()
            .contains(&format!("authorization: bearer {TOKEN}").to_ascii_lowercase()));
        let query = request_body(request);
        for fragment in [
            "LABELED_EVENT",
            "UNLABELED_EVENT",
            "LabeledEvent{ id createdAt label{ id name } }",
            "UnlabeledEvent{ id createdAt label{ id name } }",
        ] {
            assert!(query.contains(fragment), "timeline query lacks {fragment}");
        }
    }
}

#[tokio::test]
async fn blocked_label_events_reject_malformed_evidence() {
    assert!(
        read_with(|_, _| {}).await.is_ok(),
        "complete label evidence must load"
    );
    for field in ["id", "createdAt", "labelId", "name", "duplicate"] {
        let outcome = read_with(|key, body| {
            if key != "issueTimelinePage2" {
                return;
            }
            let nodes = body["data"]["node"]["timelineItems"]["nodes"]
                .as_array_mut()
                .unwrap();
            let event = nodes
                .iter_mut()
                .find(|n| n["__typename"] == "UnlabeledEvent")
                .unwrap();
            match field {
                "id" => event["id"] = json!(""),
                "createdAt" => event["createdAt"] = json!("2026-02-31T00:00:00Z"),
                "labelId" => event["label"]["id"] = json!(""),
                "name" => event["label"]["name"] = Value::Null,
                "duplicate" => event["id"] = json!("LE_1"),
                _ => unreachable!(),
            }
        })
        .await;
        assert!(
            outcome.is_err(),
            "malformed {field} evidence must fail the whole read"
        );
    }
}

#[tokio::test]
async fn project_issue_parent_keys_keep_the_repository_and_null() {
    let server = queued_http_server(project_answers(&project_fixture(), |key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["content"]["parent"] = json!({
                "number": 42, "repository": { "nameWithOwner": "flowgauge-labs/flow-metrics-dashboard" }
            });
            page2_item(body, "PVTI_addtime")["content"]["parent"] = json!({
                "number": 99, "repository": { "nameWithOwner": "other-org/other-repo" }
            });
        }
    }));
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    let read = read.expect("the Project loads");
    let key = |id: &str| {
        serde_json::to_value(item(&read, id).issue.as_ref().unwrap()).unwrap()["parentKey"].clone()
    };
    assert_eq!(
        key("PVTI_open"),
        json!("flowgauge-labs/flow-metrics-dashboard#42")
    );
    assert_eq!(key("PVTI_addtime"), json!("other-org/other-repo#99"));
    let null_issue =
        serde_json::to_value(item(&read, "PVTI_reopen").issue.as_ref().unwrap()).unwrap();
    assert_eq!(null_issue.get("parentKey"), Some(&Value::Null));
    let requests = server.raw_requests();
    let queries: Vec<_> = requests
        .iter()
        .filter(|r| r.contains("items(first:100,after:$cursor,archivedStates"))
        .collect();
    assert_eq!(queries.len(), 2);
    for request in queries {
        let query = request_body(request);
        assert!(query.contains("parent{ number repository{ nameWithOwner } }"));
    }
}

#[tokio::test]
async fn project_issue_malformed_parent_facts_stop_the_read() {
    for parent in [
        json!({}),
        json!({"number": 0, "repository": {"nameWithOwner": "owner/repo"}}),
        json!({"number": 1.5, "repository": {"nameWithOwner": "owner/repo"}}),
        json!({"number": 1, "repository": {"nameWithOwner": ""}}),
        json!("bad"),
    ] {
        let result = read_with(|key, body| {
            if key == "itemsPage2" {
                page2_item(body, "PVTI_open")["content"]["parent"] = parent.clone();
            }
        })
        .await;
        assert_eq!(result.err(), Some(GithubFailure::BadJson), "{parent}");
    }
    let missing = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["content"]
                .as_object_mut()
                .unwrap()
                .remove("parent");
        }
    })
    .await;
    assert_eq!(missing.err(), Some(GithubFailure::BadJson));
}

#[tokio::test]
async fn an_issue_carries_its_sub_issue_count() {
    let read = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["content"]["subIssuesSummary"]["total"] = json!(2);
        }
    })
    .await
    .expect("the Project loads");
    let count = |id: &str| {
        serde_json::to_value(item(&read, id).issue.as_ref().unwrap()).unwrap()["subIssueCount"]
            .clone()
    };
    assert_eq!(
        count("PVTI_open"),
        json!(2),
        "the page receives GitHub's total"
    );
    assert_eq!(count("PVTI_addtime"), json!(0));
}

// The schema makes the summary non-null, so an issue without it is a malformed answer: read
// as zero, a parent would pass for a delivered item.
#[tokio::test]
async fn an_issue_without_its_sub_issue_count_stops_the_load() {
    let missing = read_with(|key, body| {
        if key == "itemsPage2" {
            page2_item(body, "PVTI_open")["content"]
                .as_object_mut()
                .unwrap()
                .remove("subIssuesSummary");
        }
    })
    .await;
    assert_eq!(missing.err(), Some(GithubFailure::BadJson));
}

#[test]
fn the_read_costs_five_points_a_hundred_items_plus_a_point_a_batch_plus_five() {
    assert_eq!(read_cost(0), 5);
    assert_eq!(read_cost(1), 11);
    assert_eq!(read_cost(100), 15);
    assert_eq!(read_cost(101), 21);
    assert_eq!(read_cost(605), 71);
    // The cross-references of each ten merged closing pull requests cost one point more.
    assert_eq!(merged_pulls_read_cost(0), 0);
    assert_eq!(merged_pulls_read_cost(1), 1);
    assert_eq!(merged_pulls_read_cost(10), 1);
    assert_eq!(merged_pulls_read_cost(11), 2);
}

// The schema makes the creation time a non-null DateTime, and history recovery compares event
// times with it, so one that is absent or no actual calendar instant is a malformed answer.
#[tokio::test]
async fn a_project_identity_without_its_creation_time_is_refused_before_the_walk() {
    let fixture = project_fixture();
    for created_at in [
        None,
        Some(Value::Null),
        Some(json!("")),
        Some(json!("2026-13-01T00:00:00Z")),
        Some(json!("2026-06-01T00:00:00.000Z")),
        Some(json!(1_780_272_000)),
    ] {
        let server = queued_http_server(project_answers(&fixture, |key, body| {
            if key == "identity" {
                let project = body["data"]["organization"]["projectV2"]
                    .as_object_mut()
                    .unwrap();
                match &created_at {
                    Some(value) => project.insert("createdAt".into(), value.clone()),
                    None => project.remove("createdAt"),
                };
            }
        }));
        let (read, progress) = fetch_project(&server.base, &connected_session()).await;
        assert_eq!(read.err(), Some(GithubFailure::BadJson), "{created_at:?}");
        assert_eq!(
            server.raw_requests().len(),
            1,
            "nothing past the identity read is asked for: {created_at:?}"
        );
        assert!(progress.is_empty());
    }
}

#[tokio::test]
async fn a_read_the_budget_cannot_finish_is_refused_before_it_starts() {
    // Nineteen items cost 5 * 1 + 1 + 5 = 11 points, and the four merged closing pull
    // requests' cross-references one batch more: ten refused at once, eleven refused before
    // that batch, twelve enough.
    let fixture = project_fixture();
    let mut answers = project_answers(&fixture, |_, _| {});
    let mut identity = fixture["responses"]["identity"].clone();
    identity["data"]["rateLimit"]["remaining"] = json!(10);
    answers[0] = json_response_with_header(200, "x-ratelimit-reset: 1758003600", &identity);
    let server = queued_http_server(answers);
    let (read, progress) = fetch_project(&server.base, &connected_session()).await;
    assert_eq!(
        read.err(),
        Some(GithubFailure::ProjectReadBudget {
            reset: Some(1758003600)
        })
    );
    assert_eq!(
        server.raw_requests().len(),
        1,
        "nothing past the identity read is asked for"
    );
    assert!(progress.is_empty());

    // The items fit, so the core answers; the merged stage refuses before its batch.
    let mut answers = project_answers(&fixture, |_, _| {});
    identity["data"]["rateLimit"]["remaining"] = json!(11);
    answers[0] = json_response_with_header(200, "x-ratelimit-reset: 1758003600", &identity);
    let server = queued_http_server(answers);
    let state = connected_session();
    core_stage(&server.base, &state).await;
    assert_eq!(
        merged_stage(&server.base, &state).await.err(),
        Some(GithubFailure::ProjectReadBudget {
            reset: Some(1758003600)
        })
    );
    assert_eq!(
        server.raw_requests().len(),
        9,
        "the items are read, and no cross-reference batch is sent"
    );

    let read = read_with(|key, body| {
        if key == "identity" {
            body["data"]["rateLimit"]["remaining"] = json!(12);
        }
    })
    .await;
    assert!(read.is_ok(), "exactly the cost is enough: {:?}", read.err());
}

// A GraphQL refusal is an HTTP 200 with an `errors` array; `type` names the class when GitHub
// knows it. The header pair is how a rate limit says when to come back.
fn errors_body(errors: Value) -> Value {
    json!({ "data": null, "errors": errors })
}

fn headers(pairs: &[(&str, &str)]) -> reqwest::header::HeaderMap {
    let mut h = reqwest::header::HeaderMap::new();
    for (name, value) in pairs {
        h.append(
            reqwest::header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
            reqwest::header::HeaderValue::from_str(value).unwrap(),
        );
    }
    h
}

#[test]
fn project_response_refuses_errors_rate_limits_and_a_malformed_envelope() {
    let none = headers(&[]);
    let data = json!({ "organization": { "projectV2": { "id": "PVT_1" } } });
    assert_eq!(
        classify_project_response(200, &none, &json!({ "data": data })).unwrap(),
        data
    );

    // A typed limit shows the primary reset only with zero remaining; otherwise Retry-After
    // metadata or generic guidance applies.
    assert_eq!(
        classify_project_response(
            200,
            &headers(&[("x-ratelimit-reset", "1758000000")]),
            &errors_body(json!([{ "type": "RATE_LIMITED", "message": "API rate limit exceeded" }]))
        )
        .err(),
        Some(GithubFailure::RateLimited {
            reset: None,
            retry: None
        })
    );
    assert_eq!(
        classify_project_response(
            200,
            &headers(&[("retry-after", "60")]),
            &errors_body(json!([{ "type": "RATE_LIMITED" }]))
        )
        .err(),
        Some(GithubFailure::RateLimited {
            reset: None,
            retry: Some(60)
        })
    );
    assert_eq!(
        classify_project_response(
            200,
            &none,
            &errors_body(json!([{ "type": "RATE_LIMITED" }]))
        )
        .err(),
        Some(GithubFailure::RateLimited {
            reset: None,
            retry: None
        })
    );

    for refusal in ["NOT_FOUND", "FORBIDDEN", "INSUFFICIENT_SCOPES"] {
        assert_eq!(
            classify_project_response(200, &none, &errors_body(json!([{ "type": refusal }]))).err(),
            Some(GithubFailure::ProjectUnreadable),
            "{refusal} is the Project the app cannot see"
        );
    }
    assert_eq!(
        classify_project_response(
            200,
            &none,
            &errors_body(json!([{ "message": "Parse error on \"}\"" }]))
        )
        .err(),
        Some(GithubFailure::QueryError)
    );

    // Partial data beside an error is the trap: half a Project would read as a complete one.
    let partial = json!({
        "data": { "organization": { "projectV2": { "id": "PVT_1" } } },
        "errors": [{ "type": "SERVICE_UNAVAILABLE", "path": ["organization", "projectV2", "items"] }]
    });
    assert_eq!(
        classify_project_response(200, &none, &partial).err(),
        Some(GithubFailure::QueryError),
        "data beside an error is never handed on"
    );

    for malformed in [
        json!({}),
        json!({ "data": null }),
        json!({ "data": "not an object" }),
        json!({ "data": {}, "errors": {} }),
        Value::Null,
    ] {
        assert_eq!(
            classify_project_response(200, &none, &malformed).err(),
            Some(GithubFailure::BadJson),
            "{malformed} is not a GraphQL envelope"
        );
    }

    assert_eq!(
        classify_project_response(401, &none, &Value::Null).err(),
        Some(GithubFailure::AuthRevoked)
    );
    assert_eq!(
        classify_project_response(403, &none, &Value::Null).err(),
        Some(GithubFailure::Forbidden)
    );
    assert_eq!(
        classify_project_response(403, &headers(&[("retry-after", "30")]), &Value::Null).err(),
        Some(GithubFailure::RateLimited {
            reset: None,
            retry: Some(30)
        })
    );
    assert_eq!(
        classify_project_response(502, &none, &Value::Null).err(),
        Some(GithubFailure::HttpStatus { status: 502 })
    );
}

#[test]
fn project_items_the_app_cannot_read_are_named() {
    let items = vec![
        json!({"id": "a", "type": "ISSUE", "content": {"number": 7}}),
        json!({"id": "b", "type": "DRAFT_ISSUE", "content": {"title": "a note"}}),
        json!({"id": "c", "type": "REDACTED", "content": null}),
        json!({"id": "d", "type": "PULL_REQUEST", "content": null}),
    ];
    assert_eq!(
        unreadable_project_items(&items),
        vec!["c (REDACTED)", "d (PULL_REQUEST)"]
    );
}
