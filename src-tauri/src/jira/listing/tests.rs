use super::*;
use crate::jira::pull::FLAG_FIELD_ID;

#[test]
fn flatten_page_issues_records_valid_and_flags_bad_rows_partial() {
    // Shared by both listing modes (board /board/{id}/issue + project /search/jql), so its
    // partial-vs-record contract is the one place that decides whether a malformed row is a
    // silent all-null or an honest failure. Valid rows are kept; a missing-fields row, a
    // path-injection key and an unusable issue id are each recorded as partial by key; an
    // empty-key row is dropped.
    let arr = vec![
        json!({ "key": "FS-1", "id": "10001", "fields": { "summary": "ok" } }), // valid → kept
        json!({ "key": "FS-2", "id": "10002" }), // no fields → partial
        json!({ "key": "../x", "id": "10003", "fields": { "summary": "evil" } }), // path-injection key → partial
        json!({ "fields": { "summary": "no key" } }), // empty key → dropped silently
        json!({ "key": "FS-4", "fields": { "summary": "no id" } }), // no id → partial
        json!({ "key": "FS-5", "id": "10a5", "fields": { "summary": "bad id" } }), // non-numeric id → partial
        json!({ "key": "FS-3", "id": "10006", "fields": { "summary": "ok2" } }),   // valid → kept
    ];
    let mut listed = Vec::new();
    let mut errors = Vec::new();
    let mut partial = false;
    let mut seen_keys = std::collections::HashSet::new();
    flatten_page_issues(
        &arr,
        FLAG_FIELD_ID,
        &mut listed,
        &mut errors,
        &mut partial,
        &mut seen_keys,
    );
    let keys: Vec<&str> = listed.iter().map(|(k, _, _)| k.as_str()).collect();
    assert_eq!(keys, vec!["FS-1", "FS-3"]); // only the two valid records
                                            // The issue id rides along: the bulk changelog response joins on it, never on the key.
    let ids: Vec<&str> = listed.iter().map(|(_, id, _)| id.as_str()).collect();
    assert_eq!(ids, vec!["10001", "10006"]);
    assert!(partial); // a missing-fields row, a bad key and an unusable id all flip partial
                      // Recorded by key, in order — including the two rows that carry no joinable id, which are
                      // named as failures rather than listed with a changelog we could never fetch.
    assert_eq!(
        errors,
        vec![
            "FS-2".to_string(),
            "../x".to_string(),
            "FS-4".to_string(),
            "FS-5".to_string()
        ]
    );
    // The empty-key row carries no usable identity at all → dropped with no error and no record.
    assert_eq!(listed.len() + errors.len(), 6);
}

#[test]
fn flatten_page_issues_dedupes_a_key_repeated_across_pages() {
    // startAt-cursor drift on a concurrently edited board can re-serve the same
    // key on a later page. A shared seen_keys set (spanning both calls, as the real caller
    // does across pages) must keep the key exactly once — never fetch/list it twice.
    let page1 = vec![
        json!({ "key": "FS-1", "id": "10001", "fields": { "summary": "one" } }),
        json!({ "key": "FS-2", "id": "10002", "fields": { "summary": "two" } }),
    ];
    let page2 = vec![
        json!({ "key": "FS-2", "id": "10002", "fields": { "summary": "two again (drifted cursor)" } }), // dup of page1
        json!({ "key": "FS-3", "id": "10003", "fields": { "summary": "three" } }),
    ];
    let mut listed = Vec::new();
    let mut errors = Vec::new();
    let mut partial = false;
    let mut seen_keys = std::collections::HashSet::new();
    flatten_page_issues(
        &page1,
        FLAG_FIELD_ID,
        &mut listed,
        &mut errors,
        &mut partial,
        &mut seen_keys,
    );
    flatten_page_issues(
        &page2,
        FLAG_FIELD_ID,
        &mut listed,
        &mut errors,
        &mut partial,
        &mut seen_keys,
    );
    let keys: Vec<&str> = listed.iter().map(|(k, _, _)| k.as_str()).collect();
    assert_eq!(keys, vec!["FS-1", "FS-2", "FS-3"]); // FS-2 listed exactly once, not twice
}

#[test]
fn moved_since_creation_needs_a_non_initial_category_and_a_later_category_change() {
    // The proof that a bulk drain is broken rests on this predicate, so a FALSE proof is the
    // costly direction (a fallback plus a session-long disable) and every row below is
    // hand-authored against Jira's documented category keys. Both clauses are needed: a
    // workflow may create straight into an In Progress status (category alone would false-prove
    // every never-moved issue on it), and the creation-time value of statuscategorychangedate
    // is undocumented (date alone would false-prove a create write that stamps it a few ms late).
    let row = |key: Value, created: Value, changed: Value| json!({ "statusCategoryKey": key, "created": created, "statuscategorychangedate": changed });
    let (c, later) = (
        "2026-03-01T09:00:00.000+0000",
        "2026-03-02T09:00:00.000+0000",
    );
    assert!(moved_since_creation(&row(
        json!("done"),
        json!(c),
        json!(later)
    )));
    assert!(moved_since_creation(&row(
        json!("indeterminate"),
        json!(c),
        json!(later)
    )));
    // Created straight into In Progress and never moved: the category date never advanced.
    assert!(!moved_since_creation(&row(
        json!("indeterminate"),
        json!(c),
        json!(c)
    )));
    // A create write that stamped the category date late, on a To Do-initial workflow.
    assert!(!moved_since_creation(&row(
        json!("new"),
        json!(c),
        json!(later)
    )));
    assert!(!moved_since_creation(&row(
        json!("undefined"),
        json!(c),
        json!(later)
    )));
    // A rendering where the later instant reads earlier (a DST boundary): not proven, safely.
    assert!(!moved_since_creation(&row(
        json!("done"),
        json!(later),
        json!(c)
    )));
    // Missing, null or non-string input is never a proof — including a missing `created`,
    // which a naive Option comparison would rank BELOW any present date.
    assert!(!moved_since_creation(&row(
        Value::Null,
        json!(c),
        json!(later)
    )));
    assert!(!moved_since_creation(&row(
        json!("done"),
        Value::Null,
        json!(later)
    )));
    assert!(!moved_since_creation(&row(
        json!("done"),
        json!(c),
        Value::Null
    )));
    assert!(!moved_since_creation(&row(
        json!("done"),
        json!(1),
        json!(2)
    )));
    assert!(!moved_since_creation(&json!({})));
}

#[test]
// Single-source binding with the JS jiraLinksToDependencies (scripts/lib/live-issue-mapping.test.mjs):
// this half pins raw → flattened, the JS half pins flattened → dependencies, one fixture.
fn flatten_fields_flattens_issue_links_from_the_shared_fixture() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/issue_links_conformance.json"
    ))
    .expect("fixture must parse");
    let out = flatten_fields(
        &json!({ "issuelinks": fixture["raw"] }),
        "customfield_10021",
    );
    assert_eq!(out["links"], fixture["flattened"]);
    // No issuelinks field at all, or a non-array, is Null (unavailable), never an empty list.
    assert_eq!(
        flatten_fields(&json!({ "summary": "S" }), "customfield_10021")["links"],
        Value::Null
    );
    assert_eq!(
        flatten_fields(&json!({ "issuelinks": Value::Null }), "customfield_10021")["links"],
        Value::Null
    );
    // An empty array stays an empty array: links were returned, the issue has none.
    assert_eq!(
        flatten_fields(&json!({ "issuelinks": [] }), "customfield_10021")["links"],
        json!([])
    );
}

#[test]
fn flatten_fields_retains_only_parent_key_and_preserves_invalid_shapes() {
    let fields = json!({
        "parent": { "id": "123", "key": "OUTSIDE-9", "fields": { "summary": "Outside" } }
    });
    assert_eq!(
        flatten_fields(&fields, "customfield_10021")["parent"],
        json!({ "key": "OUTSIDE-9" })
    );
    assert_eq!(
        flatten_fields(&json!({}), "customfield_10021")["parent"],
        Value::Null
    );
    assert_eq!(
        flatten_fields(&json!({ "parent": null }), "customfield_10021")["parent"],
        Value::Null
    );
    for parent in [json!({}), json!({ "key": null })] {
        assert_eq!(
            flatten_fields(&json!({ "parent": parent }), "customfield_10021")["parent"],
            json!({ "key": null })
        );
    }
    for parent in [json!(0), json!(true), json!("OUTSIDE-9"), json!([])] {
        assert_eq!(
            flatten_fields(&json!({ "parent": parent }), "customfield_10021")["parent"],
            parent
        );
    }
    for key in [
        json!(0),
        json!(true),
        json!([]),
        json!({ "unexpected": "value" }),
    ] {
        assert_eq!(
            flatten_fields(
                &json!({ "parent": { "id": "123", "key": key } }),
                "customfield_10021"
            )["parent"],
            json!({ "key": key })
        );
    }
    for key in [json!(""), json!(" OUTSIDE-9 ")] {
        assert_eq!(
            flatten_fields(&json!({ "parent": { "key": key } }), "customfield_10021")["parent"],
            json!({ "key": key })
        );
    }
}

#[test]
fn flatten_fields_lifts_nested_names_and_reads_the_flag() {
    let f = json!({
        "summary": "S",
        "issuetype": { "name": "Story" },
        "status": { "name": "In Progress", "statusCategory": { "name": "In Progress", "key": "indeterminate" } },
        "customfield_10021": [{ "value": "Impediment" }],
    });
    let out = flatten_fields(&f, "customfield_10021");
    assert_eq!(out["summary"], json!("S"));
    assert_eq!(out["issuetype"], json!("Story"));
    assert_eq!(out["status"], json!("In Progress"));
    assert_eq!(out["statusCategory"], json!("In Progress"));
    assert_eq!(out["statusCategoryKey"], json!("indeterminate")); // the documented key, not the display name
    assert_eq!(out["flagged"], json!(true)); // present + non-null → flagged

    // Absent flag field → false; missing nested paths collapse to Null (not a panic).
    let bare = flatten_fields(&json!({ "summary": "S" }), "customfield_10021");
    assert_eq!(bare["flagged"], json!(false));
    assert_eq!(bare["issuetype"], Value::Null);
    assert_eq!(bare["statusCategoryKey"], Value::Null);
    // Explicit null flag → false (matches the "present + non-empty = on" rule).
    assert_eq!(
        flatten_fields(
            &json!({ "customfield_10021": Value::Null }),
            "customfield_10021"
        )["flagged"],
        json!(false)
    );
    // A PRESENT-but-EMPTY value (a cleared multi-select that serializes as [] / {} / "") is NOT
    // flagged — a bare `!is_null()` test would wrongly count these as currently blocked.
    assert_eq!(
        flatten_fields(&json!({ "customfield_10021": [] }), "customfield_10021")["flagged"],
        json!(false)
    );
    assert_eq!(
        flatten_fields(&json!({ "customfield_10021": {} }), "customfield_10021")["flagged"],
        json!(false)
    );
    assert_eq!(
        flatten_fields(&json!({ "customfield_10021": "" }), "customfield_10021")["flagged"],
        json!(false)
    );
    // A tenant-specific flag id is honoured (the portability fix): reads the resolved id,
    // not a hardcoded one, so a board where Flagged is customfield_10300 still flags.
    let other = flatten_fields(
        &json!({ "customfield_10300": [{ "value": "Impediment" }] }),
        "customfield_10300",
    );
    assert_eq!(other["flagged"], json!(true));
}

#[test]
fn flag_value_is_on_requires_present_and_non_empty() {
    assert!(flag_value_is_on(&json!([{ "value": "Impediment" }]))); // set multi-select
    assert!(flag_value_is_on(&json!("Impediment"))); // a non-empty string
    assert!(!flag_value_is_on(&Value::Null)); // cleared → null
    assert!(!flag_value_is_on(&json!([]))); // cleared → empty array
    assert!(!flag_value_is_on(&json!({}))); // cleared → empty object
    assert!(!flag_value_is_on(&json!(""))); // cleared → empty string
}

#[test]
fn project_jql_quotes_the_key_so_a_reserved_word_cant_break_jql() {
    // A normal key behaves the same as the unquoted form.
    assert_eq!(project_jql("TEAM"), "project=\"TEAM\" ORDER BY created ASC");
    // A reserved-word key (valid_project accepts it) is quoted, not concatenated into a syntax
    // error: `project=ORDER ORDER BY ...` would be invalid JQL; the quoted form is well-formed.
    assert_eq!(
        project_jql("ORDER"),
        "project=\"ORDER\" ORDER BY created ASC"
    );
    assert!(project_jql("AND").contains("project=\"AND\""));
}
