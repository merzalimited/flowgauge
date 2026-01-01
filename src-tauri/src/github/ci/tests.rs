use super::*;
use serde_json::{json, Value};

const H1: &str = "1111111111111111111111111111111111111111";
const H2: &str = "2222222222222222222222222222222222222222";
const H3: &str = "3333333333333333333333333333333333333333";
const H4: &str = "4444444444444444444444444444444444444444";
const OPENED: &str = "2026-09-01T09:00:00Z";
const MERGED: &str = "2026-09-01T18:00:00Z";

// An instant on the pull request's day, in `github_instant`'s shape.
fn at(hour: u32, minute: u32) -> String {
    format!("2026-09-01T{hour:02}:{minute:02}:00Z")
}

// Overlays `fields` on a default JSON object and reads it as GitHub's answer would be read.
fn from_json<T: for<'de> Deserialize<'de>>(mut base: Value, fields: Value) -> T {
    base.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    serde_json::from_value(base).unwrap()
}

// A completed, successful `pull_request` run of workflow 7 on H1, in check suite 500.
fn run(fields: Value) -> WorkflowRun {
    from_json(
        json!({
            "id": 1, "workflow_id": 7, "event": "pull_request", "run_attempt": 1,
            "head_sha": H1, "head_branch": "feature/start", "status": "completed",
            "conclusion": "success", "created_at": at(10, 0), "run_started_at": at(10, 0),
            "check_suite_id": 500, "head_repository": { "full_name": "octo/repo" }
        }),
        fields,
    )
}

// A completed, successful github-actions `test` check run in check suite 500.
fn check_run(fields: Value) -> CheckRun {
    from_json(
        json!({
            "id": 1, "name": "test", "app": { "slug": "github-actions" },
            "check_suite": { "id": 500 }, "status": "completed", "conclusion": "success",
            "started_at": at(10, 0)
        }),
        fields,
    )
}

fn ready(at: &str) -> DraftEvent {
    DraftEvent::Ready(at.to_string())
}

fn draft(at: &str) -> DraftEvent {
    DraftEvent::Draft(at.to_string())
}

fn counted(failed_heads: u32, green: bool) -> CiVerdict {
    CiVerdict::Counted {
        failed_heads,
        green,
    }
}

// The Actions route as the read runs it: the check runs of only the heads the decision names
// are read, then every head is judged and the walk gives the verdict. Returns the verdict and
// the heads whose check runs were read.
fn actions<'a>(
    (created_at, merged_at, events): (&str, &str, &[DraftEvent]),
    runs: &'a [WorkflowRun],
    mut check_runs: HashMap<&str, Vec<CheckRun>>,
    head_ref_oid: &str,
) -> (CiVerdict, Vec<&'a str>) {
    let intervals = ready_intervals(created_at, merged_at, events).unwrap();
    let read = heads_needing_check_runs(runs, merged_at, &intervals, head_ref_oid);
    check_runs.retain(|sha, _| read.contains(sha));
    let heads = head_verdicts_from_runs(runs, &check_runs, merged_at, &intervals, head_ref_oid);
    (pr_verdict(&heads), read)
}

// Opened ready and never drafted: ready from OPENED to MERGED.
fn ready_throughout() -> (&'static str, &'static str, &'static [DraftEvent]) {
    (OPENED, MERGED, &[])
}

#[test]
fn ready_intervals_run_from_each_ready_event_to_the_next_draft_event_or_the_merge() {
    let (t1, t2, t3) = (at(10, 0), at(11, 0), at(12, 0));
    assert_eq!(
        ready_intervals(OPENED, MERGED, &[]),
        Ok(vec![(OPENED, MERGED)]),
        "no events: ready throughout"
    );
    // Opened as a draft; events arrive out of time order and are sorted.
    let events = [ready(&t3), draft(&t2), ready(&t1)];
    assert_eq!(
        ready_intervals(OPENED, MERGED, &events),
        Ok(vec![(t1.as_str(), t2.as_str()), (t3.as_str(), MERGED)])
    );
    // A first CONVERT_TO_DRAFT means it opened ready.
    let events = [draft(&t1), ready(&t2)];
    assert_eq!(
        ready_intervals(OPENED, MERGED, &events),
        Ok(vec![(OPENED, t1.as_str()), (t2.as_str(), MERGED)])
    );
}

#[test]
fn two_consecutive_events_of_one_type_make_the_pull_request_unreadable() {
    let (t1, t2, t3) = (at(10, 0), at(11, 0), at(12, 0));
    assert_eq!(
        ready_intervals(OPENED, MERGED, &[ready(&t1), ready(&t2)]),
        Err(CiVerdict::Unreadable)
    );
    assert_eq!(
        ready_intervals(OPENED, MERGED, &[draft(&t1), ready(&t2), ready(&t3)]),
        Err(CiVerdict::Unreadable)
    );
    assert_eq!(
        ready_intervals(OPENED, MERGED, &[draft(&t1), draft(&t2)]),
        Err(CiVerdict::Unreadable)
    );
}

#[test]
fn a_pass_at_a_convert_to_draft_instant_is_not_ready_and_one_at_a_ready_instant_is() {
    // Draft, ready at 10:00, draft at 11:00, ready at 12:00, merged: H1's only pass decides
    // whether the walk ends before H2's failure.
    let (t1, t2, t3) = (at(10, 0), at(11, 0), at(12, 0));
    let events = [ready(&t1), draft(&t2), ready(&t3)];
    let pr = |pass_at: &str| {
        let runs = [
            run(json!({ "id": 1, "created_at": pass_at })),
            run(
                json!({ "id": 2, "head_sha": H2, "conclusion": "failure", "created_at": at(13, 0) }),
            ),
            run(json!({ "id": 3, "head_sha": H3, "created_at": at(14, 0) })),
        ];
        actions((OPENED, MERGED, &events), &runs, HashMap::new(), H3).0
    };
    assert_eq!(pr(&t2), counted(1, true), "a pass at the draft instant");
    assert_eq!(pr(&t3), counted(0, true), "a pass at the ready instant");
}

#[test]
fn g1_a_placeholder_pass_on_a_replaced_draft_head_does_not_end_the_count() {
    let ready_at = at(11, 0);
    let events = [ready(&ready_at)];
    let runs = [
        run(json!({ "id": 1, "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "failure", "created_at": at(12, 0) })),
        run(json!({ "id": 3, "head_sha": H3, "created_at": at(13, 0) })),
    ];
    let (verdict, _) = actions((OPENED, MERGED, &events), &runs, HashMap::new(), H3);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn g2_a_placeholder_pass_on_the_merged_head_is_witnessed_by_being_merged() {
    let ready_at = at(11, 0);
    let events = [ready(&ready_at)];
    let runs = [run(json!({ "created_at": at(10, 0) }))];
    let (verdict, _) = actions((OPENED, MERGED, &events), &runs, HashMap::new(), H1);
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn g3_pull_request_1552_counts_no_failed_head_and_is_green() {
    // Opened as a draft; the draft placeholder passed at 23:18:46; ready at 23:20:32 and the
    // real suite passed at 23:20:34 on the same head; converted to draft, force-pushed to a new
    // head, ready again, merged.
    let events = [
        ready("2026-09-27T23:20:32Z"),
        draft("2026-09-27T23:29:44Z"),
        ready("2026-09-27T23:35:22Z"),
    ];
    let pr = ("2026-09-27T23:18:40Z", "2026-09-27T23:45:32Z", &events[..]);
    let runs = [
        run(
            json!({ "id": 1, "event": "pull_request_target", "created_at": "2026-09-27T23:18:46Z" }),
        ),
        run(
            json!({ "id": 2, "event": "pull_request_target", "created_at": "2026-09-27T23:20:34Z" }),
        ),
        run(
            json!({ "id": 3, "event": "pull_request_target", "head_sha": H2, "created_at": "2026-09-27T23:35:24Z" }),
        ),
    ];
    let (verdict, _) = actions(pr, &runs, HashMap::new(), H2);
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn g4_a_superseded_cancelled_run_does_not_block_its_sibling_success() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "cancelled", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "created_at": at(10, 5) })),
        run(json!({ "id": 3, "head_sha": H2, "conclusion": "failure", "created_at": at(11, 0) })),
        run(json!({ "id": 4, "head_sha": H3, "created_at": at(12, 0) })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H3);
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn tw_a_workflows_push_and_pull_request_runs_are_judged_separately() {
    let runs = [
        run(json!({ "id": 1, "event": "push", "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "event": "pull_request", "created_at": at(10, 1) })),
        run(json!({ "id": 3, "head_sha": H2, "conclusion": "failure", "created_at": at(11, 0) })),
        run(json!({ "id": 4, "head_sha": H3, "created_at": at(12, 0) })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H3);
    assert_eq!(verdict, counted(2, true));
}

#[test]
fn ti_the_greater_id_is_the_latest_run_at_an_equal_created_at() {
    let runs = [
        run(json!({ "id": 11, "created_at": at(10, 0) })),
        run(json!({ "id": 10, "conclusion": "cancelled", "created_at": at(10, 0) })),
        run(json!({ "id": 12, "head_sha": H2, "conclusion": "failure", "created_at": at(11, 0) })),
        run(json!({ "id": 13, "head_sha": H3, "created_at": at(12, 0) })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H3);
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn a_a_red_head_then_a_witnessed_green_counts_one() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(11, 0) })),
    ];
    let (verdict, read) = actions(ready_throughout(), &runs, HashMap::new(), H2);
    assert_eq!(verdict, counted(1, true));
    assert!(read.is_empty(), "no cancelled or re-run run: {read:?}");
}

#[test]
fn d_a_cancelled_run_hiding_a_failed_check_run_is_read_and_red() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "cancelled", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(11, 0) })),
    ];
    let check_runs = HashMap::from([(H1, vec![check_run(json!({ "conclusion": "failure" }))])]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H2);
    assert_eq!(read, vec![H1]);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn g_a_re_run_to_a_pass_is_red_from_its_earlier_attempt_and_green() {
    let runs = [run(json!({ "run_attempt": 2 }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "conclusion": "failure" })),
            check_run(json!({ "id": 2, "started_at": at(10, 20) })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(read, vec![H1]);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn m1_multi_a_head_red_and_witnessed_green_counts_once_and_ends_the_walk() {
    let runs = [
        run(json!({ "id": 1, "run_attempt": 2, "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "failure", "created_at": at(11, 0) })),
        run(json!({ "id": 3, "head_sha": H3, "created_at": at(12, 0) })),
    ];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "conclusion": "failure" })),
            check_run(json!({ "id": 2 })),
        ],
    )]);
    let (verdict, _) = actions(ready_throughout(), &runs, check_runs, H3);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn m2_no_hidden_attempt_check_runs_are_read_after_the_first_witnessed_green() {
    let runs = [
        run(json!({ "id": 1, "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "cancelled", "created_at": at(11, 0) })),
    ];
    let (verdict, read) = actions(ready_throughout(), &runs, HashMap::new(), H2);
    assert_eq!(verdict, counted(0, true));
    assert!(read.is_empty(), "read after the witnessed green: {read:?}");
}

#[test]
fn i_an_incomplete_head_before_the_first_witnessed_green_makes_the_pull_request_incomplete() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({
            "id": 2, "head_sha": H2, "status": "in_progress", "conclusion": null,
            "created_at": at(11, 0)
        })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H2);
    assert_eq!(
        verdict,
        CiVerdict::Incomplete { unplaceable: false },
        "[red, incomplete]"
    );

    let runs = [
        run(json!({ "id": 1, "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(11, 0) })),
        run(json!({
            "id": 3, "head_sha": H3, "status": "in_progress", "conclusion": null,
            "created_at": at(12, 0)
        })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H3);
    assert_eq!(verdict, counted(1, true), "[red, green, incomplete]");
}

#[test]
fn j_only_skipped_or_cancelled_runs_give_no_checks() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "skipped", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "cancelled", "created_at": at(11, 0) })),
    ];
    let check_runs = HashMap::from([(H2, vec![check_run(json!({ "conclusion": "cancelled" }))])]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H2);
    assert_eq!(read, vec![H2]);
    assert_eq!(verdict, CiVerdict::NoChecks);
}

#[test]
fn k_two_workflows_on_one_head_one_failed_count_the_head_once() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "workflow_id": 8, "created_at": at(10, 0) })),
        run(json!({ "id": 3, "head_sha": H2, "created_at": at(11, 0) })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H2);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn n_an_early_failed_push_run_on_a_commit_list_sha_counts() {
    let runs = [
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(10, 0) })),
        run(json!({ "id": 1, "event": "push", "conclusion": "failure", "created_at": at(8, 0) })),
    ];
    let (verdict, _) = actions(ready_throughout(), &runs, HashMap::new(), H2);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn n2_a_pass_made_before_the_pull_request_opened_does_not_end_the_count() {
    // Opened as a draft at 09:00, ready at 11:00: H1's push pass precedes the opening, H2's
    // pass is the draft placeholder, H3 fails after ready, H4 passes.
    let ready_at = at(11, 0);
    let events = [ready(&ready_at)];
    let runs = [
        run(json!({ "id": 4, "head_sha": H4, "created_at": at(13, 0) })),
        run(json!({ "id": 3, "head_sha": H3, "conclusion": "failure", "created_at": at(12, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(10, 0) })),
        run(json!({ "id": 1, "event": "push", "created_at": at(8, 0) })),
    ];
    let (verdict, _) = actions((OPENED, MERGED, &events), &runs, HashMap::new(), H4);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn x_a_foreign_suites_failure_and_another_apps_check_run_are_not_red_in_the_runs_judge() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "cancelled", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "check_suite_id": 501, "created_at": at(11, 0) })),
    ];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "app": { "slug": "circleci" }, "conclusion": "failure" })),
            check_run(json!({ "id": 2, "check_suite": { "id": 999 }, "conclusion": "failure" })),
            check_run(json!({ "id": 3, "conclusion": "cancelled" })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H2);
    assert_eq!(read, vec![H1]);
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn pull_request_1925_reads_passed_at_the_merge_though_a_re_run_after_it_failed() {
    // The attempt that stood at the merge passed; a re-run started after the merge failed.
    let runs = [run(json!({
        "run_attempt": 2, "conclusion": "failure", "created_at": at(17, 0),
        "run_started_at": at(18, 10)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 11) })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(0, true));
    assert_eq!(read, vec![H1]);
}

#[test]
fn a_re_run_after_the_merge_that_passed_leaves_the_failure_at_the_merge_red() {
    let runs = [run(json!({
        "run_attempt": 2, "created_at": at(17, 0), "run_started_at": at(18, 10)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "conclusion": "failure", "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "started_at": at(18, 11) })),
        ],
    )]);
    let (verdict, _) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(1, false));
}

#[test]
fn several_re_runs_after_the_merge_are_all_left_out() {
    // Attempts 2 and 3 both started after the merge; the failure of attempt 2 is not counted
    // although attempt 3, the latest, began later still.
    let runs = [run(json!({
        "run_attempt": 3, "created_at": at(17, 0), "run_started_at": at(18, 30)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 11) })),
            check_run(json!({ "id": 3, "started_at": at(18, 31) })),
        ],
    )]);
    let (verdict, _) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn a_pass_before_the_merge_stands_though_an_attempt_after_it_failed() {
    // Attempt 1 failed and attempt 2 passed before the merge; attempt 3 failed after it.
    let runs = [run(json!({
        "run_attempt": 3, "conclusion": "failure", "created_at": at(17, 0),
        "run_started_at": at(18, 30)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "conclusion": "failure", "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "started_at": at(17, 31) })),
            check_run(json!({ "id": 3, "conclusion": "failure", "started_at": at(18, 31) })),
        ],
    )]);
    let (verdict, _) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(1, true));
}

#[test]
fn a_re_run_starting_at_the_merge_counts_by_its_conclusion_and_is_not_read() {
    let runs = [run(json!({
        "run_attempt": 2, "conclusion": "failure", "created_at": at(17, 0),
        "run_started_at": MERGED
    }))];
    let (verdict, read) = actions(ready_throughout(), &runs, HashMap::new(), H1);
    assert_eq!(verdict, counted(1, false));
    assert!(read.is_empty(), "{read:?}");
}

#[test]
fn a_first_attempt_that_started_after_the_merge_counts_by_its_conclusion() {
    // A first attempt queued before the merge is the attempt that stood at the merge.
    let runs = [run(json!({
        "run_attempt": 1, "conclusion": "failure", "created_at": at(17, 0),
        "run_started_at": at(18, 10)
    }))];
    let (verdict, read) = actions(ready_throughout(), &runs, HashMap::new(), H1);
    assert_eq!(verdict, counted(1, false));
    assert!(read.is_empty(), "{read:?}");
}

#[test]
fn a_re_run_with_no_start_time_is_judged_by_its_check_runs_at_the_merge() {
    let runs = [run(json!({
        "run_attempt": 2, "conclusion": "failure", "created_at": at(17, 0),
        "run_started_at": null
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 11) })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(0, true));
    assert_eq!(read, vec![H1]);
}

#[test]
fn a_job_of_the_attempt_at_the_merge_that_started_after_it_counts_when_one_re_run_followed() {
    // Attempt 1 stood at the merge; its `test` started after the merge but before attempt 2
    // did, and failed. Check run 3 is attempt 2's copy of the passed `build`.
    let runs = [run(json!({
        "run_attempt": 2, "created_at": at(17, 0), "run_started_at": at(18, 20)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "name": "build", "started_at": at(17, 30) })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 5) })),
            check_run(json!({ "id": 3, "name": "build", "started_at": at(17, 30) })),
            check_run(json!({ "id": 4, "started_at": at(18, 20) })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(1, false));
    assert_eq!(read, vec![H1]);
}

#[test]
fn a_late_check_run_no_attempt_can_be_told_for_leaves_the_pull_request_incomplete_though_red() {
    // Check run 2 may be attempt 1's or attempt 2's, and `test` has no check run by the merge.
    let runs = [run(json!({
        "run_attempt": 3, "created_at": at(17, 0), "run_started_at": at(18, 40)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({
                "id": 1, "name": "lint", "conclusion": "failure", "started_at": at(17, 30)
            })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 5) })),
            check_run(json!({ "id": 3, "started_at": at(18, 41) })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, CiVerdict::Incomplete { unplaceable: true });
    assert_eq!(read, vec![H1]);
}

#[test]
fn a_run_re_run_after_the_merge_witnesses_by_when_it_was_created() {
    // Opened as a draft, ready at 10:15: H1's pass ends the walk before H2's failure only if
    // H1's run was created while ready, whenever its check run started.
    let ready_at = at(10, 15);
    let events = [ready(&ready_at)];
    let pr = |created_at: String, started_at: String| {
        let runs = [
            run(json!({
                "id": 1, "run_attempt": 2, "conclusion": "failure", "created_at": created_at,
                "run_started_at": at(18, 10)
            })),
            run(json!({
                "id": 2, "head_sha": H2, "conclusion": "failure", "created_at": at(11, 0),
                "check_suite_id": 501
            })),
        ];
        let check_runs = HashMap::from([(
            H1,
            vec![
                check_run(json!({ "id": 1, "started_at": started_at })),
                check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 11) })),
            ],
        )]);
        actions((OPENED, MERGED, &events), &runs, check_runs, H2).0
    };
    assert_eq!(
        pr(at(10, 0), at(10, 20)),
        counted(1, false),
        "created while a draft"
    );
    assert_eq!(
        pr(at(10, 20), at(10, 25)),
        counted(0, true),
        "created while ready"
    );
}

#[test]
fn two_workflows_re_run_after_the_merge_are_judged_apart_though_they_share_a_job_name() {
    // Workflow 7 stood cancelled at the merge: neither green nor red.
    let runs = [
        run(json!({
            "id": 1, "run_attempt": 2, "created_at": at(17, 0), "run_started_at": at(18, 10)
        })),
        run(json!({
            "id": 2, "workflow_id": 8, "run_attempt": 2, "created_at": at(17, 0),
            "run_started_at": at(18, 10), "check_suite_id": 501
        })),
    ];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "conclusion": "cancelled", "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "check_suite": { "id": 501 }, "started_at": at(17, 2) })),
            check_run(json!({ "id": 3, "started_at": at(18, 11) })),
            check_run(json!({ "id": 4, "check_suite": { "id": 501 }, "started_at": at(18, 11) })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, CiVerdict::NoChecks);
    assert_eq!(read, vec![H1]);
}

#[test]
fn a_queued_check_run_of_a_re_run_after_the_merge_is_left_to_that_later_attempt() {
    let runs = [run(json!({
        "run_attempt": 2, "status": "in_progress", "conclusion": null,
        "created_at": at(17, 0), "run_started_at": at(18, 10)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "started_at": at(17, 1) })),
            check_run(json!({
                "id": 2, "status": "queued", "conclusion": null, "started_at": null
            })),
        ],
    )]);
    let (verdict, read) = actions(ready_throughout(), &runs, check_runs, H1);
    assert_eq!(verdict, counted(0, true));
    assert_eq!(read, vec![H1]);
}

fn commits(shas: &[&str]) -> Vec<PullCommit> {
    shas.iter()
        .map(|sha| from_json(json!({}), json!({ "sha": sha })))
        .collect()
}

fn fallback(
    events: &[DraftEvent],
    shas: &[&str],
    all_by_sha: HashMap<&str, Vec<CheckRun>>,
    head_ref_oid: &str,
) -> CiVerdict {
    let intervals = ready_intervals(OPENED, MERGED, events).unwrap();
    pr_verdict(
        &head_verdicts_from_check_runs(
            &commits(shas),
            &all_by_sha,
            &HashMap::new(),
            MERGED,
            &intervals,
            head_ref_oid,
        )
        .unwrap(),
    )
}

#[test]
fn u_the_fallback_takes_the_latest_check_run_per_app_and_name_and_witnesses_by_start() {
    // Opened as a draft, ready at 10:15. H1's `test` failed, then its re-run passed at 10:30
    // inside the ready interval; codecov's own `test` is neutral. H2 fails under another app,
    // H3 is merged and green.
    let ready_at = at(10, 15);
    let events = [ready(&ready_at)];
    let all_by_sha = HashMap::from([
        (
            H1,
            vec![
                check_run(json!({ "id": 1, "conclusion": "failure" })),
                check_run(json!({ "id": 2, "started_at": at(10, 30) })),
                check_run(
                    json!({ "id": 3, "app": { "slug": "codecov" }, "conclusion": "neutral" }),
                ),
            ],
        ),
        (
            H2,
            vec![check_run(
                json!({ "id": 4, "app": { "slug": "circleci" }, "conclusion": "failure" }),
            )],
        ),
        (H3, vec![check_run(json!({ "id": 5 }))]),
    ]);
    assert_eq!(
        fallback(&events, &[H1, H2, H3], all_by_sha, H3),
        counted(1, true)
    );
}

#[test]
fn the_fallback_counts_any_apps_failure_and_waits_on_an_unfinished_latest_check_run() {
    let all_by_sha = HashMap::from([
        (
            H1,
            vec![check_run(
                json!({ "app": { "slug": "circleci" }, "conclusion": "failure" }),
            )],
        ),
        (H2, vec![check_run(json!({}))]),
    ]);
    assert_eq!(fallback(&[], &[H1, H2], all_by_sha, H2), counted(1, true));

    let all_by_sha = HashMap::from([
        (
            H1,
            vec![
                check_run(json!({ "id": 1 })),
                check_run(json!({ "id": 2, "status": "in_progress", "conclusion": null })),
            ],
        ),
        (H2, vec![check_run(json!({ "id": 3 }))]),
    ]);
    assert_eq!(
        fallback(&[], &[H1, H2], all_by_sha, H2),
        CiVerdict::Incomplete { unplaceable: false }
    );
}

#[test]
fn a_fallback_head_whose_latest_check_run_did_not_pass_is_not_green() {
    // H1's `test` passed, then its latest `test` concluded `blocker`; `lint` passed. H2 is red,
    // H3 merged and green. H1 is green only if every latest check run passed, so the walk
    // continues past it.
    let pr = |blocker: &str| {
        let all_by_sha = HashMap::from([
            (
                H1,
                vec![
                    check_run(json!({ "id": 1 })),
                    check_run(json!({ "id": 2, "conclusion": blocker })),
                    check_run(json!({ "id": 3, "name": "lint" })),
                ],
            ),
            (
                H2,
                vec![check_run(json!({ "id": 4, "conclusion": "failure" }))],
            ),
            (H3, vec![check_run(json!({ "id": 5 }))]),
        ]);
        fallback(&[], &[H1, H2, H3], all_by_sha, H3)
    };
    assert_eq!(pr("failure"), counted(2, true), "a latest failure");
    assert_eq!(pr("stale"), counted(1, true), "a latest stale check run");
}

#[test]
fn the_fallback_ignores_a_check_run_started_after_the_merge() {
    // H1 passed before the merge; a closed-trigger check run failed on it afterwards.
    let all_by_sha = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "started_at": at(17, 0) })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 30) })),
        ],
    )]);
    assert_eq!(fallback(&[], &[H1], all_by_sha, H1), counted(0, true));
}

// A successful `ci/circleci` status, posted at 10:00.
fn status(fields: Value) -> CommitStatus {
    from_json(
        json!({
            "id": 1, "state": "success", "context": "ci/circleci", "created_at": at(10, 0)
        }),
        fields,
    )
}

// A completed, successful circleci `test` check run.
fn circleci(fields: Value) -> CheckRun {
    let mut circleci = json!({ "app": { "slug": "circleci" }, "check_suite": { "id": 900 } });
    circleci
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    check_run(circleci)
}

// The route with another reporter present, as the read runs it: every head in
// `ordered_heads` order judged on its runs, check runs and statuses, a GitHub Actions check
// run counting only on a head with a hidden attempt its runs do not already make red, or under
// a run re-run after the merge.
fn every_reporter(
    (created_at, merged_at, events): (&str, &str, &[DraftEvent]),
    shas: &[&str],
    runs: &[WorkflowRun],
    check_runs: HashMap<&str, Vec<CheckRun>>,
    statuses: HashMap<&str, Vec<CommitStatus>>,
    head_ref_oid: &str,
) -> CiVerdict {
    let intervals = ready_intervals(created_at, merged_at, events).unwrap();
    let heads: Result<Vec<HeadVerdict>, CiVerdict> = ordered_heads(&commits(shas), runs)
        .iter()
        .map(|sha| {
            head_verdict_on_walk(
                sha,
                runs,
                check_runs.get(sha.as_str()).map_or(&[][..], Vec::as_slice),
                statuses.get(sha.as_str()).map_or(&[][..], Vec::as_slice),
                merged_at,
                &intervals,
                head_ref_oid,
            )
        })
        .collect();
    heads.map_or_else(|unreadable| unreadable, |heads| pr_verdict(&heads))
}

// Statuses alone on each head, ready throughout.
fn statuses_only(
    shas: &[&str],
    statuses: HashMap<&str, Vec<CommitStatus>>,
    head_ref_oid: &str,
) -> CiVerdict {
    every_reporter(
        ready_throughout(),
        shas,
        &[],
        HashMap::new(),
        statuses,
        head_ref_oid,
    )
}

#[test]
fn a_failed_status_then_a_witnessed_passing_status_counts_one_failed_head() {
    let statuses = HashMap::from([
        (H1, vec![status(json!({ "id": 1, "state": "failure" }))]),
        (
            H2,
            vec![status(json!({ "id": 2, "created_at": at(11, 0) }))],
        ),
    ]);
    assert_eq!(statuses_only(&[H1, H2], statuses, H2), counted(1, true));
}

#[test]
fn an_error_status_is_red() {
    let statuses = HashMap::from([
        (H1, vec![status(json!({ "id": 1, "state": "error" }))]),
        (
            H2,
            vec![status(json!({ "id": 2, "created_at": at(11, 0) }))],
        ),
    ]);
    assert_eq!(statuses_only(&[H1, H2], statuses, H2), counted(1, true));
}

#[test]
fn a_pending_latest_status_before_the_first_witnessed_green_makes_the_pull_request_incomplete() {
    let statuses = HashMap::from([
        (H1, vec![status(json!({ "id": 1, "state": "pending" }))]),
        (
            H2,
            vec![status(json!({ "id": 2, "created_at": at(11, 0) }))],
        ),
    ]);
    assert_eq!(
        statuses_only(&[H1, H2], statuses, H2),
        CiVerdict::Incomplete { unplaceable: false }
    );
}

#[test]
fn two_statuses_sharing_an_id_on_one_commit_leave_the_pull_request_unreadable() {
    // Which of the two is the context's latest would depend on the answer's order: a failure
    // then a success, or the reverse.
    let statuses = HashMap::from([
        (H1, vec![status(json!({ "id": 1, "state": "failure" }))]),
        (
            H2,
            vec![
                status(json!({ "id": 2, "state": "failure", "created_at": at(11, 0) })),
                status(json!({ "id": 2, "created_at": at(11, 5) })),
            ],
        ),
    ]);
    assert_eq!(
        statuses_only(&[H1, H2], statuses, H2),
        CiVerdict::Unreadable
    );
}

#[test]
fn f6_actions_and_another_apps_reds_count_each_head_once_and_another_app_blocks_green() {
    // Opened as a draft, ready at 10:15. H1 is red from its run only; H2's run passed while a
    // draft and circleci failed on it; H3 is red from its run and circleci; H4 is merged.
    let ready_at = at(10, 15);
    let events = [ready(&ready_at)];
    let runs = [
        run(json!({ "id": 1, "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(10, 5) })),
        run(json!({ "id": 3, "head_sha": H3, "conclusion": "failure", "created_at": at(11, 0) })),
        run(json!({ "id": 4, "head_sha": H4, "created_at": at(12, 0) })),
    ];
    let check_runs = HashMap::from([
        (
            H2,
            vec![circleci(
                json!({ "id": 1, "conclusion": "failure", "started_at": at(10, 5) }),
            )],
        ),
        (
            H3,
            vec![circleci(
                json!({ "id": 2, "conclusion": "failure", "started_at": at(11, 0) }),
            )],
        ),
    ]);
    assert_eq!(
        every_reporter(
            (OPENED, MERGED, &events),
            &[H1, H2, H3, H4],
            &runs,
            check_runs,
            HashMap::new(),
            H4
        ),
        counted(3, true)
    );
}

#[test]
fn a_head_red_from_a_run_a_check_run_and_a_status_counts_once() {
    let runs = [
        run(json!({ "id": 1, "conclusion": "failure", "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(11, 0) })),
    ];
    let check_runs = HashMap::from([(H1, vec![circleci(json!({ "conclusion": "failure" }))])]);
    let statuses = HashMap::from([(H1, vec![status(json!({ "state": "failure" }))])]);
    assert_eq!(
        every_reporter(
            ready_throughout(),
            &[H1, H2],
            &runs,
            check_runs,
            statuses,
            H2
        ),
        counted(1, true)
    );
}

#[test]
fn n1_a_hidden_attempts_failure_counts_on_a_head_after_one_green_by_its_runs() {
    // H1's runs pass but circleci fails it; H2's cancelled run hides a failed attempt under a
    // kept suite; H3 is merged and green.
    let runs = [
        run(json!({ "id": 1, "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "cancelled", "created_at": at(11, 0) })),
        run(json!({ "id": 3, "head_sha": H3, "created_at": at(12, 0) })),
    ];
    let check_runs = HashMap::from([
        (
            H1,
            vec![circleci(json!({ "id": 1, "conclusion": "failure" }))],
        ),
        (
            H2,
            vec![check_run(
                json!({ "id": 2, "conclusion": "failure", "started_at": at(11, 0) }),
            )],
        ),
    ]);
    assert_eq!(
        every_reporter(
            ready_throughout(),
            &[H1, H2, H3],
            &runs,
            check_runs,
            HashMap::new(),
            H3
        ),
        counted(2, true)
    );
}

#[test]
fn a_re_run_after_the_merge_is_judged_at_the_merge_on_the_walk() {
    // One pull request's runs and check runs, with a passing status from another reporter.
    let runs = [run(json!({
        "run_attempt": 2, "conclusion": "failure", "created_at": at(17, 0),
        "run_started_at": at(18, 10)
    }))];
    let check_runs = HashMap::from([(
        H1,
        vec![
            check_run(json!({ "id": 1, "started_at": at(17, 1) })),
            check_run(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 11) })),
        ],
    )]);
    let statuses = HashMap::from([(H1, vec![status(json!({ "created_at": at(17, 30) }))])]);
    assert_eq!(
        every_reporter(ready_throughout(), &[H1], &runs, check_runs, statuses, H1),
        counted(0, true)
    );
}

#[test]
fn f16_a_status_witnesses_by_when_it_was_posted() {
    // Opened as a draft, ready at 10:15: H1's pass ends the walk before H2's failure only if
    // it was posted while ready.
    let ready_at = at(10, 15);
    let events = [ready(&ready_at)];
    let pr = |posted_at: String| {
        let statuses = HashMap::from([
            (
                H1,
                vec![status(json!({ "id": 1, "created_at": posted_at }))],
            ),
            (
                H2,
                vec![status(
                    json!({ "id": 2, "state": "failure", "created_at": at(11, 0) }),
                )],
            ),
            (
                H3,
                vec![status(json!({ "id": 3, "created_at": at(12, 0) }))],
            ),
        ]);
        every_reporter(
            (OPENED, MERGED, &events),
            &[H1, H2, H3],
            &[],
            HashMap::new(),
            statuses,
            H3,
        )
    };
    assert_eq!(pr(at(10, 10)), counted(1, true), "posted while a draft");
    assert_eq!(pr(at(10, 20)), counted(0, true), "posted while ready");
}

// The merged head H1 judged on its statuses alone.
fn merged_head_statuses(statuses: Vec<CommitStatus>) -> CiVerdict {
    statuses_only(&[H1], HashMap::from([(H1, statuses)]), H1)
}

#[test]
fn a_status_context_first_posted_after_the_merge_is_ignored() {
    let statuses = vec![
        status(json!({ "id": 1, "context": "ci", "created_at": at(17, 0) })),
        status(json!({ "id": 2, "context": "late", "state": "failure", "created_at": at(18, 30) })),
    ];
    assert_eq!(merged_head_statuses(statuses), counted(0, true));
}

#[test]
fn a_post_merge_failure_after_a_pre_merge_success_adds_no_red() {
    let statuses = vec![
        status(json!({ "id": 1, "created_at": at(17, 0) })),
        status(json!({ "id": 2, "state": "failure", "created_at": at(18, 30) })),
    ];
    assert_eq!(merged_head_statuses(statuses), counted(0, true));
}

#[test]
fn a_context_pending_at_the_merge_resolves_by_its_first_post_merge_result() {
    let pending = || status(json!({ "id": 1, "state": "pending", "created_at": at(17, 0) }));
    let after = |id: u64, state: &str, minute: u32| {
        status(json!({ "id": id, "state": state, "created_at": at(18, minute) }))
    };
    assert_eq!(
        merged_head_statuses(vec![pending(), after(2, "success", 30)]),
        counted(0, true),
        "a post-merge success"
    );
    assert_eq!(
        merged_head_statuses(vec![pending(), after(2, "failure", 30)]),
        counted(1, false),
        "a post-merge failure"
    );
    assert_eq!(
        merged_head_statuses(vec![pending()]),
        CiVerdict::Incomplete { unplaceable: false },
        "no post-merge status"
    );
    assert_eq!(
        merged_head_statuses(vec![
            pending(),
            after(2, "pending", 10),
            after(3, "failure", 20),
            after(4, "success", 30),
        ]),
        counted(1, false),
        "the first post-merge result, not the latest"
    );
}

#[test]
fn another_apps_check_run_started_after_the_merge_is_ignored_and_one_not_started_counts() {
    let merged_head = |check_runs: Vec<CheckRun>| {
        every_reporter(
            ready_throughout(),
            &[H1],
            &[],
            HashMap::from([(H1, check_runs)]),
            HashMap::new(),
            H1,
        )
    };
    let passed = || circleci(json!({ "id": 1, "started_at": at(17, 0) }));
    assert_eq!(
        merged_head(vec![
            passed(),
            circleci(json!({ "id": 2, "conclusion": "failure", "started_at": at(18, 30) })),
        ]),
        counted(0, true),
        "started after the merge"
    );
    assert_eq!(
        merged_head(vec![
            passed(),
            circleci(
                json!({ "id": 2, "status": "queued", "conclusion": null, "started_at": null }),
            ),
        ]),
        CiVerdict::Incomplete { unplaceable: false },
        "not started"
    );
}

#[test]
fn another_reporter_is_revealed_only_by_evidence_from_before_the_merge() {
    let (before, after) = (at(17, 0), at(18, 30));
    let none: &[CommitStatus] = &[];
    assert!(
        reveals_other_reporter(
            &[check_run(json!({ "app": null, "started_at": before }))],
            none,
            MERGED
        ),
        "a check run with no app"
    );
    assert!(
        reveals_other_reporter(&[circleci(json!({ "started_at": before }))], none, MERGED),
        "circleci"
    );
    assert!(
        reveals_other_reporter(&[], &[status(json!({ "created_at": before }))], MERGED),
        "a status"
    );
    assert!(
        !reveals_other_reporter(&[check_run(json!({}))], none, MERGED),
        "github-actions only"
    );
    assert!(
        !reveals_other_reporter(
            &[
                check_run(json!({ "id": 1 })),
                circleci(json!({ "id": 2, "started_at": after }))
            ],
            &[status(json!({ "created_at": after }))],
            MERGED
        ),
        "only after the merge"
    );
}

fn ordered(shas: &[&str], runs: &[WorkflowRun]) -> Vec<String> {
    ordered_heads(&commits(shas), runs)
}

#[test]
fn a_replaced_head_whose_run_came_after_the_listed_green_head_is_never_judged() {
    let runs = [
        run(json!({ "id": 1, "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "failure", "created_at": at(11, 0) })),
    ];
    assert_eq!(ordered(&[H1], &runs), [H1, H2]);
    let verdict = every_reporter(
        ready_throughout(),
        &[H1],
        &runs,
        HashMap::new(),
        HashMap::new(),
        H1,
    );
    assert_eq!(verdict, counted(0, true));
}

#[test]
fn a_replaced_head_sits_before_the_first_listed_head_with_a_later_run() {
    let runs = [
        run(json!({ "id": 1, "created_at": at(11, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "conclusion": "failure", "created_at": at(10, 0) })),
    ];
    assert_eq!(ordered(&[H1], &runs), [H2, H1]);
    let verdict = every_reporter(
        ready_throughout(),
        &[H1],
        &runs,
        HashMap::new(),
        HashMap::new(),
        H1,
    );
    assert_eq!(verdict, counted(1, true));

    // Between two listed heads, and two replaced heads among themselves by their runs.
    let runs = [
        run(json!({ "id": 1, "created_at": at(10, 0) })),
        run(json!({ "id": 2, "head_sha": H2, "created_at": at(10, 40) })),
        run(json!({ "id": 3, "head_sha": H4, "created_at": at(10, 30) })),
        run(json!({ "id": 4, "head_sha": H3, "created_at": at(11, 0) })),
    ];
    assert_eq!(ordered(&[H1, H3], &runs), [H1, H4, H2, H3]);
}

#[test]
fn a_replaced_head_earlier_than_every_listed_run_goes_before_listed_heads_without_runs() {
    // H1 is listed with no run, so it anchors nothing.
    let runs = [
        run(json!({ "id": 1, "head_sha": H2, "created_at": at(11, 0) })),
        run(json!({ "id": 2, "head_sha": H3, "created_at": at(10, 0) })),
    ];
    assert_eq!(ordered(&[H1, H2], &runs), [H3, H1, H2]);
}

#[test]
fn a_runs_list_lacking_the_merged_head_calls_for_a_cross_check() {
    assert!(!runs_carry_merged_head(&[], H2), "V1, V2: an empty list");
    let runs = [run(json!({}))];
    assert!(
        !runs_carry_merged_head(&runs, H2),
        "V4: runs, none on the merged head"
    );
    assert!(runs_carry_merged_head(&runs, H1));
}

#[test]
fn v1_v4_a_github_actions_check_run_started_by_the_merge_is_evidence_the_list_is_short() {
    let before = check_run(json!({ "started_at": at(17, 0) }));
    assert_eq!(
        cross_check_page(1, &[before], true, MERGED),
        Ok(CrossCheck::Evidence)
    );
    let at_merge = check_run(json!({ "started_at": MERGED }));
    assert_eq!(
        cross_check_page(1, &[at_merge], false, MERGED),
        Ok(CrossCheck::Evidence)
    );
    // A queued run not yet started is safer read again than cached away.
    let queued = check_run(json!({ "status": "queued", "conclusion": null, "started_at": null }));
    assert_eq!(
        cross_check_page(1, &[queued], false, MERGED),
        Ok(CrossCheck::Evidence)
    );
    // The first evidencing check run settles it on any page.
    let later_page = [
        check_run(json!({ "started_at": at(19, 0) })),
        check_run(json!({ "id": 2 })),
    ];
    assert_eq!(
        cross_check_page(3, &later_page, true, MERGED),
        Ok(CrossCheck::Evidence)
    );
}

#[test]
fn v2_v5_v6_no_github_actions_check_run_started_by_the_merge_leaves_the_list_clean() {
    assert_eq!(
        cross_check_page(1, &[], false, MERGED),
        Ok(CrossCheck::Clean),
        "V2"
    );
    let after_merge = check_run(json!({ "started_at": "2026-09-01T18:00:01Z" }));
    assert_eq!(
        cross_check_page(1, &[after_merge], false, MERGED),
        Ok(CrossCheck::Clean),
        "V5"
    );
    let other_apps = [
        check_run(json!({ "id": 1, "app": { "slug": "circleci" } })),
        check_run(json!({ "id": 2, "app": null, "started_at": null })),
    ];
    assert_eq!(
        cross_check_page(1, &other_apps, false, MERGED),
        Ok(CrossCheck::Clean),
        "V6"
    );
}

#[test]
fn v7_three_pages_without_evidence_and_another_page_are_capped() {
    let other_app = [check_run(json!({ "app": { "slug": "circleci" } }))];
    assert_eq!(
        cross_check_page(1, &other_app, true, MERGED),
        Ok(CrossCheck::NextPage)
    );
    assert_eq!(
        cross_check_page(2, &other_app, true, MERGED),
        Ok(CrossCheck::NextPage)
    );
    assert_eq!(
        cross_check_page(3, &other_app, false, MERGED),
        Ok(CrossCheck::Clean)
    );
    assert_eq!(
        cross_check_page(3, &other_app, true, MERGED),
        Err(CiVerdict::Capped)
    );
}

#[test]
fn githubs_answers_narrow_to_the_named_fields() {
    // Shaped like GitHub's documented examples, with fields the narrow structs drop.
    let run: WorkflowRun = serde_json::from_value(json!({
        "id": 30433642, "name": "Build", "node_id": "MDEyOldvcmtmbG93IFJ1bjI2OTI4OQ==",
        "head_branch": "fix/retry", "head_sha": H1, "path": ".github/workflows/build.yml@main",
        "display_title": "Update README.md", "run_number": 562, "event": "pull_request",
        "status": "completed", "conclusion": "failure", "workflow_id": 159038,
        "check_suite_id": 414944374, "url": "https://api.github.com/repos/octo/repo/actions/runs/30433642",
        "created_at": "2020-01-22T19:33:08Z", "run_started_at": "2020-01-22T19:33:08Z",
        "run_attempt": 2,
        "actor": { "login": "octocat" }, "head_commit": { "message": "Create linter.yaml" },
        "head_repository": { "id": 217723378, "full_name": "octo/repo", "owner": { "login": "octo" } }
    }))
    .unwrap();
    assert_eq!(
        (
            run.id,
            run.workflow_id,
            run.event.as_str(),
            run.run_attempt,
            run.check_suite_id
        ),
        (30433642, 159038, "pull_request", 2, 414944374)
    );
    assert_eq!(
        (
            run.head_sha.as_str(),
            run.head_branch.as_deref(),
            run.head_repository.full_name.as_str()
        ),
        (H1, Some("fix/retry"), "octo/repo")
    );
    assert_eq!(
        (
            run.status.as_deref(),
            run.conclusion.as_deref(),
            run.created_at.as_str()
        ),
        (Some("completed"), Some("failure"), "2020-01-22T19:33:08Z")
    );
    assert_eq!(run.run_started_at.as_deref(), Some("2020-01-22T19:33:08Z"));

    let check: CheckRun = serde_json::from_value(json!({
        "id": 4, "head_sha": H1, "external_id": "", "status": "completed",
        "conclusion": "neutral", "started_at": "2018-05-04T01:14:52Z",
        "completed_at": "2018-05-04T01:14:52Z", "name": "mighty_readme",
        "output": { "title": "Mighty Readme report", "text": "You may have some misspelled words" },
        "check_suite": { "id": 5 }, "app": { "id": 1, "slug": "octoapp", "owner": { "login": "github" } },
        "pull_requests": []
    }))
    .unwrap();
    assert_eq!(
        (
            check.id,
            check.name.as_str(),
            check.status.as_str(),
            check.conclusion.as_deref()
        ),
        (4, "mighty_readme", "completed", Some("neutral"))
    );
    assert_eq!(
        (
            check.app.map(|app| app.slug),
            check.check_suite.map(|suite| suite.id)
        ),
        (Some("octoapp".to_string()), Some(5))
    );
    assert_eq!(check.started_at.as_deref(), Some("2018-05-04T01:14:52Z"));

    let commit: PullCommit =
        serde_json::from_value(json!({ "sha": H4, "commit": { "message": "Fix all the bugs" } }))
            .unwrap();
    assert_eq!(commit.sha, H4);

    let status: CommitStatus = serde_json::from_value(json!({
        "url": "https://api.github.com/repos/octocat/Hello-World/statuses/6dcb09b5b57875f334f61aebed695e2e4193db5e",
        "avatar_url": "https://github.com/images/error/hubot_happy.gif", "id": 1,
        "node_id": "MDY6U3RhdHVzMQ==", "state": "success",
        "description": "Build has completed successfully",
        "target_url": "https://ci.example.com/1000/output",
        "context": "continuous-integration/jenkins", "created_at": "2012-07-20T01:19:13Z",
        "updated_at": "2012-07-20T01:19:13Z",
        "creator": { "login": "octocat", "id": 1, "type": "User", "site_admin": false }
    }))
    .unwrap();
    assert_eq!(
        (
            status.id,
            status.state.as_str(),
            status.context.as_str(),
            status.created_at.as_str()
        ),
        (
            1,
            "success",
            "continuous-integration/jenkins",
            "2012-07-20T01:19:13Z"
        )
    );
}

#[test]
fn a_commit_status_whose_created_at_is_not_an_instant_is_refused() {
    for created_at in [
        json!("2026-09-01 10:00:00Z"),
        json!("2026-09-01T10:00:00.000Z"),
        json!(null),
    ] {
        let answer = json!({
            "id": 1, "state": "failure", "context": "ci", "created_at": created_at
        });
        assert!(
            serde_json::from_value::<CommitStatus>(answer).is_err(),
            "{created_at}"
        );
    }
}

#[test]
fn a_run_whose_run_started_at_is_not_an_instant_is_refused() {
    let answer = |run_started_at: Value| {
        json!({
            "id": 1, "workflow_id": 7, "event": "pull_request", "run_attempt": 2,
            "head_sha": H1, "head_branch": "feature/start", "status": "completed",
            "conclusion": "failure", "created_at": at(10, 0), "run_started_at": run_started_at,
            "check_suite_id": 500, "head_repository": { "full_name": "octo/repo" }
        })
    };
    for run_started_at in [
        json!("2026-09-01 10:00:00Z"),
        json!("2026-09-01T10:00:00.000Z"),
    ] {
        assert!(
            serde_json::from_value::<WorkflowRun>(answer(run_started_at.clone())).is_err(),
            "{run_started_at}"
        );
    }
    assert!(serde_json::from_value::<WorkflowRun>(answer(json!(null))).is_ok());
    assert_eq!(
        serde_json::from_value::<WorkflowRun>(answer(json!(null)))
            .unwrap()
            .run_started_at,
        None
    );
}

#[test]
fn a_commit_status_in_a_state_github_does_not_document_is_refused() {
    let answer =
        |state: &str| json!({ "id": 1, "state": state, "context": "ci", "created_at": at(10, 0) });
    for state in ["error", "failure", "pending", "success"] {
        assert!(
            serde_json::from_value::<CommitStatus>(answer(state)).is_ok(),
            "{state}"
        );
    }
    for state in ["stale", "cancelled", "Success", ""] {
        assert!(
            serde_json::from_value::<CommitStatus>(answer(state)).is_err(),
            "{state}"
        );
    }
}
