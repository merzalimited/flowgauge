use super::validate::valid_issue_key;
use serde_json::{json, Value};

// Build the issue-listing JQL. The project key is QUOTED so a key equal to a JQL reserved word
// (ORDER, AND, OR, NOT — all accepted by valid_project's alnum/underscore charset) can't break the
// query (`project=ORDER ORDER BY ...` is a syntax error). valid_project already bars '"', so the
// quoted value can't smuggle a closing quote. Pure so it's unit-tested.
pub(super) fn project_jql(project: &str) -> String {
    format!("project=\"{project}\" ORDER BY created ASC")
}

// The current Flagged value is "on" only when it's PRESENT and NON-EMPTY. A cleared multi-select
// custom field can serialize as null OR an empty array/object/string depending on the tenant; a bare
// `!is_null()` test would count a cleared `[]`/`{}`/`""` as flagged, inflating "Currently blocked".
// Pure so it's unit-tested.
fn flag_value_is_on(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
        Value::String(s) => !s.trim().is_empty(),
        Value::Bool(b) => *b,
        _ => true, // a present number/other scalar — treat as flagged
    }
}

// Flatten the nested REST issue.fields into the flat shape jiraIssueToCsvRow reads. `flag_field`
// is the resolved (tenant-specific) Flagged custom-field id; the current-flag bool reads from it.
fn flatten_fields(f: &Value, flag_field: &str) -> Value {
    // Lift a nested name out of the REST issue.fields; a missing intermediate collapses to Null.
    let at = |ptr: &str| -> Value { f.pointer(ptr).cloned().unwrap_or(Value::Null) };
    json!({
        "summary": f.get("summary").cloned().unwrap_or(Value::Null),
        "issuetype": at("/issuetype/name"),
        "status": at("/status/name"),
        "statusCategory": at("/status/statusCategory/name"),
        // The category KEY (new / indeterminate / done / undefined) is the documented invariant the
        // moved_since_creation proof reads; the name above is presentation and stays for the JS.
        "statusCategoryKey": at("/status/statusCategory/key"),
        "resolution": at("/resolution/name"),
        "priority": at("/priority/name"),
        "assignee": at("/assignee/displayName"),
        "reporter": at("/reporter/displayName"),
        "project": at("/project/key"),
        // Keep malformed parent values intact for the JavaScript import refusal.
        "parent": match f.get("parent") {
            Some(Value::Object(parent)) => json!({ "key": parent.get("key").cloned().unwrap_or(Value::Null) }),
            parent => parent.cloned().unwrap_or(Value::Null),
        },
        "labels": f.get("labels").cloned().unwrap_or(Value::Null), // array of strings; the JS joins it
        "created": f.get("created").cloned().unwrap_or(Value::Null),
        "resolutiondate": f.get("resolutiondate").cloned().unwrap_or(Value::Null),
        "updated": f.get("updated").cloned().unwrap_or(Value::Null),
        "statuscategorychangedate": f.get("statuscategorychangedate").cloned().unwrap_or(Value::Null),
        // current flag = the resolved Flagged custom field is present and non-EMPTY (see flag_value_is_on).
        "flagged": f.get(flag_field).is_some_and(flag_value_is_on),
        // The issue's links, flattened; Null when the pull returned no issuelinks field.
        "links": flatten_issue_links(f.get("issuelinks")),
    })
}

// Flatten the REST `issuelinks` array to what the JS dependency reader needs: the link
// type's name and both descriptions, which END of the link this issue is on, and the linked
// issue's key, summary and status. On issue X, `inwardIssue: Y` reads "X <type.inward> Y", so
// `direction: "inward"` is the blocked-by direction; the JS decides dependency-ness by the
// inward text against its allowlist. Absent or non-array → Null, so the JS can tell "the pull
// returned no links field" (linking off, or nothing the account may see) from "no links"
// (an empty array). An entry lacking both issue objects has no end to read and is dropped.
// Single-sourced against the JS twin via fixtures/issue_links_conformance.json.
fn flatten_issue_links(raw: Option<&Value>) -> Value {
    let Some(links) = raw.and_then(|v| v.as_array()) else {
        return Value::Null;
    };
    let text = |v: &Value, ptr: &str| -> Value { v.pointer(ptr).cloned().unwrap_or(Value::Null) };
    let out: Vec<Value> = links
        .iter()
        .filter_map(|l| {
            let (direction, issue) = match l.get("inwardIssue") {
                Some(i) => ("inward", i),
                None => ("outward", l.get("outwardIssue")?),
            };
            Some(json!({
                "typeName": text(l, "/type/name"),
                "inward": text(l, "/type/inward"),
                "outward": text(l, "/type/outward"),
                "direction": direction,
                "key": issue.get("key").cloned().unwrap_or(Value::Null),
                "summary": text(issue, "/fields/summary"),
                "status": text(issue, "/fields/status/name"),
            }))
        })
        .collect();
    Value::Array(out)
}

// This pull's listing `updated` for one issue: flatten_fields' "updated" key, read as a STRING.
// Absent, null (flatten_fields writes Null for a missing field) or a non-string is None — there is
// deliberately no fallback to created/statuscategorychangedate, because a substitute clock would be
// a different question and the honest answer to "we don't know" is to re-fetch.
pub(super) fn listing_updated(fields: &Value) -> Option<&str> {
    fields.get("updated").and_then(|v| v.as_str())
}

// A listed issue that MUST carry at least one status transition, read from the listing alone: its
// category key is not the create category AND its category changed after creation. Either fact
// alone can mislead (a workflow may create straight into an In Progress status; a create write may
// stamp the category date a few ms after `created`, which no Atlassian page rules out); together
// each closes the other's gap. Any missing, null or non-string field, an unknown key, or an
// equal-or-earlier date is false: "not proven" is the safe direction, because a false proof costs a
// whole-drain fallback plus a session-long bulk disable while a missed proof costs nothing. String
// comparison on purpose, mirroring reusable_histories' byte-equality stance: both strings come from
// ONE listing response in ONE zone and format, and the one rendering divergence (a DST boundary
// between the two instants) can only make a later instant read earlier, i.e. "not proven".
pub(super) fn moved_since_creation(fields: &Value) -> bool {
    let key = fields.get("statusCategoryKey").and_then(|v| v.as_str());
    if !matches!(key, Some("indeterminate" | "done")) {
        return false;
    }
    match (
        fields.get("created").and_then(|v| v.as_str()),
        fields
            .get("statuscategorychangedate")
            .and_then(|v| v.as_str()),
    ) {
        (Some(created), Some(changed)) => changed > created,
        _ => false,
    }
}

// This pull's listing flag state for one issue: flatten_fields' "flagged" key, read as a BOOL — the
// LISTING's own answer, never a count of flag items in the (possibly filtered) changelog, or a
// possibly-broken filter would help decide how hard it is checked. Absent, null or non-bool is
// FALSE, i.e. "not known to be flagged". That is the safe direction for the one rule reading it:
// probe_sample widens its sample only when NO eligible issue is flagged, so a `true` default would
// let an unreadable field SUPPRESS the widening — and the widening exists precisely for the pull
// where no flagged issue can be sampled at all.
pub(super) fn listing_flagged(fields: &Value) -> bool {
    fields
        .get("flagged")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

// The ONE place an output issue row is built. `None` histories in → `None` out, so the caller is
// forced to record the issue as failed: there is deliberately no arm that turns an unresolved
// changelog into an empty one, which makes that corruption
// unrepresentable rather than merely avoided. An honestly-empty history vec still ships.
pub(super) fn build_issue_row(
    key: &str,
    fields: &Value,
    histories: Option<&Vec<Value>>,
) -> Option<Value> {
    histories.map(|h| {
        json!({
            "key": key,
            "fields": fields,
            "changelog": { "histories": h },
        })
    })
}

// Flatten one page's `issues` array into (key, issue id, fields) entries, recording a malformed
// key, a missing fields object or an unusable id as `partial` rather than admitting a silent
// all-null row. SHARED by both listing modes (board-scoped /board/{id}/issue and project
// /search/jql) so they can't drift on how a bad row is handled.
pub(super) fn flatten_page_issues(
    arr: &[Value],
    flag: &str,
    listed: &mut Vec<(String, String, Value)>,
    errors: &mut Vec<String>,
    partial: &mut bool,
    // Caller-owned, spans ALL pages of one pull. Guards against startAt-cursor
    // drift on a concurrently edited board serving the same key on two pages — without this a
    // dup got its changelog fetched twice and appeared twice in the output (the per-page stall
    // guard only catches a repeated page-FIRST key, not a repeat elsewhere in the page).
    seen_keys: &mut std::collections::HashSet<String>,
) {
    for iss in arr {
        let key = iss
            .get("key")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if key.is_empty() {
            continue;
        }
        // The key is interpolated into the changelog URL path — reject anything that isn't a
        // canonical PROJECT-123 so a hostile tenant can't redraw the path.
        if !valid_issue_key(&key) {
            *partial = true;
            errors.push(key);
            continue;
        }
        // The bulk changelog response identifies issues by `issueId` ONLY (never by key), so a row
        // with no usable id can't be joined to a bulk answer at all. Jira issue ids are numeric, so
        // a non-empty run of ASCII digits IS the validation (the id goes into a JSON request body,
        // not a URL path, so it needs no path-injection guard).
        let id = iss
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()));
        match (id, iss.get("fields")) {
            (Some(id), Some(f)) if !f.is_null() => {
                // Dedup the VALID-row path only: this targets a valid issue re-served across
                // pages by startAt-cursor drift (a double changelog fetch + a duplicate output
                // row). The error arms below are deliberately NOT deduped — a repeated invalid
                // / missing-fields key across pages only nudges the `failed` count, never a
                // wrong output row, so double-counting it there is harmless (by design).
                if !seen_keys.insert(key.clone()) {
                    continue; // already listed on a prior page — skip the duplicate
                }
                listed.push((key, id.to_string(), flatten_fields(f, flag)));
            }
            _ => {
                // No fields object, or no id to join a changelog to → record as partial, never a
                // silent all-null row and never a row we couldn't resolve a changelog for.
                *partial = true;
                errors.push(key);
            }
        }
    }
}

#[cfg(test)]
mod tests;
