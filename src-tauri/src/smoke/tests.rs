use super::{
    listen_for_live_report, live_line, live_probe_js, live_run, live_verdict, live_watchdog,
    live_window_config, usage_smoke_verdict, Dispatch, LiveActions, LiveRun, Terminal,
};
use crate::sync::lock_field;
use futures_util::future::BoxFuture;
use serde_json::json;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;

fn extent_read() -> serde_json::Value {
    json!({ "type": "[object Object]", "turns": 7 })
}

#[test]
fn usage_smoke_requires_disconnected_pr_command() {
    let mut payload = json!({
        "usageExtent": extent_read(),
        "usageView": { "state": "figures", "tiles": 4 },
        "githubUsagePullRequests": { "error": "not-connected" }
    });
    assert_eq!(usage_smoke_verdict(&payload), Ok(()));

    for rejected in [
        json!({ "error": "unknown command github_usage_pull_requests" }),
        json!({ "error": "invalid args: installationId" }),
        json!({ "error": "invalid args: onProgress Channel" }),
        json!({ "unexpectedSuccess": true }),
    ] {
        payload["githubUsagePullRequests"] = rejected;
        assert!(usage_smoke_verdict(&payload).is_err(), "{payload}");
    }
    payload
        .as_object_mut()
        .unwrap()
        .remove("githubUsagePullRequests");
    assert!(usage_smoke_verdict(&payload).is_err());
}

#[test]
fn usage_smoke_accepts_an_extent_with_figures() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageExtent": extent_read(), "usageView": { "state": "figures", "tiles": 4 } });
    assert_eq!(usage_smoke_verdict(&payload), Ok(()));
}

#[test]
fn usage_smoke_accepts_an_extent_with_empty_range() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageExtent": extent_read(), "usageView": { "state": "empty-range", "tiles": 0 } });
    assert_eq!(usage_smoke_verdict(&payload), Ok(()));
}

#[test]
fn usage_smoke_accepts_an_extent_with_no_turns() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageExtent": extent_read(), "usageView": { "state": "no-turns", "tiles": 0 } });
    assert_eq!(usage_smoke_verdict(&payload), Ok(()));
}

#[test]
fn usage_smoke_rejects_an_extent_with_no_turn_count() {
    let payload = json!({
        "githubUsagePullRequests": { "error": "not-connected" },
        "usageExtent": { "type": "[object Object]", "turns": null },
        "usageView": { "state": "figures", "tiles": 4 }
    });
    assert_eq!(
        usage_smoke_verdict(&payload),
        Err("usageExtent.type \"[object Object]\"".to_string())
    );
}

#[test]
fn usage_smoke_accepts_no_usage_file() {
    let payload = json!({
        "githubUsagePullRequests": { "error": "not-connected" },
        "usageExtent": { "error": "no-usage-file" },
        "usageView": { "state": "no-usage-file", "tiles": 0 }
    });
    assert_eq!(usage_smoke_verdict(&payload), Ok(()));
}

#[test]
fn usage_smoke_rejects_number_array_extent() {
    let payload = json!({
        "githubUsagePullRequests": { "error": "not-connected" },
        "usageExtent": { "type": "[object Array]", "turns": null },
        "usageView": { "state": "figures", "tiles": 4 }
    });
    assert_eq!(
        usage_smoke_verdict(&payload),
        Err("usageExtent.type \"[object Array]\"".to_string())
    );
}

#[test]
fn usage_smoke_accepts_startup_regenerate_busy_with_settled_view() {
    let payload_for = |state: &str| {
        json!({
            "githubUsagePullRequests": { "error": "not-connected" },
            "usageExtent": { "error": "busy", "regenerateRunning": true },
            "usageView": { "state": state, "tiles": 0 }
        })
    };
    for state in ["figures", "empty-range", "no-turns"] {
        assert_eq!(usage_smoke_verdict(&payload_for(state)), Ok(()), "{state}");
    }
    for state in ["pending", "no-usage-file", "busy"] {
        assert_eq!(
            usage_smoke_verdict(&payload_for(state)),
            Err(format!(
                "usageView.state {state} after usage_extent answered busy during the startup regenerate"
            )),
            "{state}"
        );
    }
}

#[test]
fn usage_smoke_rejects_waiting_and_mounting_views() {
    for usage_extent in [
        extent_read(),
        json!({ "error": "busy", "regenerateRunning": true }),
    ] {
        for state in ["waiting", "mounting"] {
            let payload = json!({
                "githubUsagePullRequests": { "error": "not-connected" },
                "usageExtent": usage_extent,
                "usageView": { "state": state, "tiles": 0 }
            });
            assert!(usage_smoke_verdict(&payload).is_err(), "{payload}");
        }
    }
}

#[test]
fn usage_smoke_rejects_busy_extent_without_startup_regenerate() {
    for usage_extent in [
        json!({ "error": "busy" }),
        json!({ "error": "busy", "regenerateRunning": false }),
        json!({ "error": "busy", "regenerateRunning": "true" }),
        json!({ "error": "busy", "regenerateRunning": 1 }),
    ] {
        let payload = json!({
            "githubUsagePullRequests": { "error": "not-connected" },
            "usageExtent": usage_extent,
            "usageView": { "state": "waiting", "tiles": 0 }
        });
        assert_eq!(
            usage_smoke_verdict(&payload),
            Err("usageExtent.error busy".to_string()),
            "{payload}"
        );
    }
}

#[test]
fn usage_smoke_rejects_other_extent_errors_during_startup_regenerate() {
    for code in [
        "usage-file-corrupt",
        "usage-file-schema",
        "io",
        "Command usage_extent not found",
    ] {
        let payload = json!({
            "githubUsagePullRequests": { "error": "not-connected" },
            "usageExtent": { "error": code, "regenerateRunning": true },
            "usageView": { "state": "waiting", "tiles": 0 }
        });
        assert_eq!(
            usage_smoke_verdict(&payload),
            Err(format!("usageExtent.error {code}")),
            "{payload}"
        );
    }
}

#[test]
fn usage_smoke_rejects_pending_view() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageExtent": extent_read(), "usageView": { "state": "pending", "tiles": 0 } });
    assert_eq!(
        usage_smoke_verdict(&payload),
        Err("usageView.state pending after usage_extent answered the store".to_string())
    );
}

#[test]
fn usage_smoke_rejects_view_error() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageExtent": extent_read(), "usageView": { "error": "boom" } });
    assert_eq!(
        usage_smoke_verdict(&payload),
        Err("usageView.error boom".to_string())
    );
}

#[test]
fn usage_smoke_rejects_missing_usage_view() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageExtent": extent_read() });
    assert_eq!(
        usage_smoke_verdict(&payload),
        Err("usageView.state missing".to_string())
    );
}

#[test]
fn usage_smoke_rejects_missing_usage_extent() {
    let payload = json!({ "githubUsagePullRequests": { "error": "not-connected" }, "usageView": { "state": "figures", "tiles": 4 } });
    assert_eq!(
        usage_smoke_verdict(&payload),
        Err("usageExtent.type null".to_string())
    );
}

const LIVE_REFUSAL: &str = "FLOWGAUGE_SMOKE_LIVE is not jira:<site>/<KEY>[/<board id>], github-project:<address> or github-repository:<owner>/<name>";

fn fresh_report() -> serde_json::Value {
    json!({
        "source": "jira",
        "failure": null,
        "jiraMode": "board",
        "readyAfterMs": 900,
        "rowsAtStart": 0,
        "kpiTilesAtStart": 0,
        "freshIngests": 1,
        "otherIngests": 0,
        "partial": false,
        "targetMatched": true,
        "startedAt": 100.25,
        "settledAt": 9000.0,
        "shownAt": 9032.5,
        "loadMs": 8932,
        "issues": 5,
        "kpiTiles": 6,
        "canvases": 4
    })
}

fn fresh_run() -> LiveRun {
    let Ok(Some(run)) = live_run(Some("jira:example.atlassian.net/ABC/42".into())) else {
        panic!("the fixture run must be accepted");
    };
    run
}

#[test]
fn live_run_accepts_the_target_forms() {
    assert!(matches!(
        live_run(Some("jira:example.atlassian.net/ABC_1".into())),
        Ok(Some(LiveRun::Jira { site, project, board_id: None }))
            if site == "example.atlassian.net" && project == "ABC_1"
    ));
    assert!(matches!(
        live_run(Some("jira:example.atlassian.net/ABC_1/42".into())),
        Ok(Some(LiveRun::Jira { site, project, board_id: Some(42) }))
            if site == "example.atlassian.net" && project == "ABC_1"
    ));
    assert!(matches!(
        live_run(Some(
            "github-project:https://github.com/orgs/x/projects/7".into()
        )),
        Ok(Some(LiveRun::GithubProject { address }))
            if address == "https://github.com/orgs/x/projects/7"
    ));
    assert!(matches!(
        live_run(Some("github-repository:octo-org/repo.name_1".into())),
        Ok(Some(LiveRun::GithubRepository { owner, name }))
            if owner == "octo-org" && name == "repo.name_1"
    ));
    assert!(matches!(live_run(None), Ok(None)));
}

#[test]
fn live_run_refuses_malformed_targets_with_one_fixed_text() {
    for value in [
        "jira:example.atlassian.net/abc/42",
        "jira:example.atlassian.net/ABC/0",
        "jira:example.atlassian.net/ABC/9007199254740992",
        "jira:ABC/42",
        "jira:./TEAM",
        "github-project:https://github.com/not-a-project",
        "github-project: https://github.com/orgs/x/projects/7",
        "github-project:https://github.com/orgs/x/projects/7 ",
        "github-repository:a/b/c",
        "",
    ] {
        assert!(
            matches!(live_run(Some(value.into())), Err(ref text) if text == LIVE_REFUSAL),
            "{value:?}"
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        let invalid = std::ffi::OsString::from_vec(b"jira:example.atlassian.net/ABC/\xff".to_vec());
        assert!(matches!(live_run(Some(invalid)), Err(ref text) if text == LIVE_REFUSAL));
    }
}

#[test]
fn live_verdict_accepts_a_fresh_rendered_load() {
    let run = fresh_run();
    let verdict = live_verdict(&run, &fresh_report().to_string());
    assert!(verdict.is_ok());
    let line = live_line(&verdict);
    let Some(report) = line.strip_prefix("SMOKE-LIVE ") else {
        panic!("not a SMOKE-LIVE line: {line}");
    };
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(report).unwrap(),
        fresh_report()
    );

    let Ok(Some(project_run)) = live_run(Some("jira:example.atlassian.net/ABC".into())) else {
        panic!("the project run must be accepted");
    };
    let mut report = fresh_report();
    report["jiraMode"] = json!("project");
    assert!(live_verdict(&project_run, &report.to_string()).is_ok());
}

#[test]
fn live_verdict_rejects_each_failed_condition() {
    let run = fresh_run();
    let Ok(Some(no_board_run)) = live_run(Some("jira:example.atlassian.net/ABC".into())) else {
        panic!("the no-board run must be accepted");
    };
    // (condition, field, broken value, whether to run without a board id)
    let mut cases: Vec<(&str, &str, serde_json::Value, bool)> = Vec::new();
    for failure in [
        "no-bridge",
        "sign-in-timeout",
        "busy",
        "board-id-needed",
        "repository-not-granted",
        "repository-list-unavailable",
        "repository-ambiguous",
        "jira-site-differs",
        "load-threw",
        "settle-timeout",
    ] {
        cases.push((failure, "failure", json!(failure), false));
    }
    cases.push(("source", "source", json!("github-project"), false));
    cases.push(("jira-mode-absent", "jiraMode", json!(null), false));
    cases.push(("board-without-id", "jiraMode", json!("board"), true));
    cases.push(("start-count", "rowsAtStart", json!(1), false));
    cases.push(("start-count", "kpiTilesAtStart", json!(1), false));
    cases.push(("ingests", "freshIngests", json!(0), false));
    cases.push(("ingests", "freshIngests", json!(2), false));
    cases.push(("ingests", "otherIngests", json!(1), false));
    cases.push(("partial", "partial", json!(true), false));
    cases.push(("target", "targetMatched", json!(false), false));
    cases.push(("rendered", "issues", json!(0), false));
    cases.push(("rendered", "kpiTiles", json!(0), false));
    cases.push(("rendered", "canvases", json!(0), false));
    cases.push(("time-order", "shownAt", json!(9000.0), false));
    cases.push(("load-ms", "loadMs", json!(0), false));

    let mut reasons: Vec<(&str, String)> = Vec::new();
    for (condition, field, value, without_board) in cases {
        let mut report = fresh_report();
        report[field] = value;
        let run = if without_board { &no_board_run } else { &run };
        let verdict = live_verdict(run, &report.to_string());
        let Err(reason) = verdict else {
            panic!("{condition} ({field}) was accepted");
        };
        assert!(!reason.is_empty(), "{condition} ({field})");
        if field == "failure" {
            assert_eq!(reason, condition);
        }
        reasons.push((condition, reason));
    }
    for (index, (condition, reason)) in reasons.iter().enumerate() {
        for (other, other_reason) in &reasons[index + 1..] {
            if condition != other {
                assert_ne!(reason, other_reason, "{condition} and {other}");
            }
        }
    }
}

#[test]
fn live_verdict_refuses_unknown_fields_without_echoing_them() {
    let mut report = fresh_report();
    report["boardName"] = json!("Secret board");
    let verdict = live_verdict(&fresh_run(), &report.to_string());
    assert!(matches!(verdict, Err(ref reason) if reason == "malformed report"));
    let line = live_line(&verdict);
    assert!(!line.contains("Secret"), "{line}");
    assert!(!line.contains('\n'), "{line:?}");
}

#[test]
fn live_probe_embeds_hostile_targets_as_literals() {
    let run = LiveRun::GithubProject {
        address: "https://github.com/orgs/a\"b/projects/1\\\n`${</script>\u{2028}".to_string(),
    };
    let script = live_probe_js(&run);
    // JSON escapes the quote, the backslash and the newline; the backtick, the template opener,
    // </script> and U+2028 are inert inside a double-quoted JavaScript string.
    let expected = concat!(
        r#"runLiveProbe({"source":"github-project","address":"https://github.com/orgs/a\"b/projects/1\\\n`${</script>"#,
        "\u{2028}",
        r#""});"#
    );
    let tail: String = script
        .chars()
        .rev()
        .take(expected.chars().count() + 40)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    assert!(script.ends_with(expected), "script tail: {tail:?}");
}

#[test]
fn a_live_run_window_uses_a_private_page_store() {
    let file: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json"))
        .expect("tauri.conf.json is JSON");
    let main = file["app"]["windows"]
        .as_array()
        .and_then(|windows| windows.iter().find(|window| window["label"] == "main"))
        .expect("tauri.conf.json configures the main window")
        .clone();
    let config: tauri::utils::config::WindowConfig =
        serde_json::from_value(main).expect("the main window is a WindowConfig");
    assert!(
        !config.incognito,
        "the production window keeps its page store"
    );

    let live = live_window_config(&config, Some(&fresh_run()));
    assert!(
        live.incognito,
        "a live run's window uses a private page store"
    );
    let mut live_fields = serde_json::to_value(&live).unwrap();
    live_fields["incognito"] = json!(false);
    assert_eq!(live_fields, serde_json::to_value(&config).unwrap());

    assert_eq!(live_window_config(&config, None), config);
}

type Queue = tokio::sync::mpsc::UnboundedReceiver<BoxFuture<'static, ()>>;

// A dispatch that queues each future for the test to run, so nothing runs behind its back.
fn queued() -> (Dispatch, Queue) {
    let (send, queue) = tokio::sync::mpsc::unbounded_channel();
    let dispatch: Dispatch = Arc::new(move |future: BoxFuture<'static, ()>| {
        send.send(future).unwrap();
    });
    (dispatch, queue)
}

// Takes the one future the last trigger queued, requiring no other, and runs it.
async fn run_the_one_queued(queue: &mut Queue) {
    let future = queue.try_recv().expect("the trigger queued no future");
    assert!(
        queue.try_recv().is_err(),
        "the trigger queued a second future"
    );
    future.await;
}

// A credential wait that runs out its 120 s limit unconfirmed.
fn unconfirmed(_action: Box<dyn FnOnce() + Send>) -> BoxFuture<'static, bool> {
    Box::pin(async {
        tokio::time::sleep(Duration::from_secs(120)).await;
        false
    })
}

// A credential wait that confirms at once and runs the action.
fn confirmed(action: Box<dyn FnOnce() + Send>) -> BoxFuture<'static, bool> {
    Box::pin(async move {
        action();
        true
    })
}

// Every line printed and every exit code, across all the actions it builds.
#[derive(Default)]
struct Recorded {
    lines: Arc<Mutex<Vec<String>>>,
    exits: Arc<Mutex<Vec<i32>>>,
}

impl Recorded {
    fn actions(
        &self,
        hold: fn(Box<dyn FnOnce() + Send>) -> BoxFuture<'static, bool>,
    ) -> LiveActions {
        let (lines, exits) = (self.lines.clone(), self.exits.clone());
        LiveActions {
            hold: Arc::new(hold),
            print: Arc::new(move |line: &str| lock_field(&lines).push(line.to_string())),
            exit: Arc::new(move |code: i32| lock_field(&exits).push(code)),
        }
    }

    fn seen(&self) -> (Vec<String>, Vec<i32>) {
        (
            lock_field(&self.lines).clone(),
            lock_field(&self.exits).clone(),
        )
    }
}

fn unclaimed() -> Arc<Terminal> {
    Arc::new(Terminal {
        claimed: AtomicBool::new(false),
    })
}

#[tokio::test(start_paused = true)]
async fn the_registered_listener_and_watchdog_take_one_terminal_decision() {
    let unconfirmed_line = r#"SMOKE-FAIL "credential-save-unconfirmed""#.to_string();

    // The report comes first and its credential wait never confirms.
    let recorded = Recorded::default();
    let terminal = unclaimed();
    let (dispatch, mut queue) = queued();
    let app = tauri::test::mock_app();
    listen_for_live_report(
        &app,
        terminal.clone(),
        fresh_run(),
        recorded.actions(unconfirmed),
        dispatch.clone(),
    );
    app.emit_str("smoke-live-result", fresh_report().to_string())
        .unwrap();
    run_the_one_queued(&mut queue).await;
    assert_eq!(recorded.seen(), (vec![unconfirmed_line.clone()], vec![]));
    let watchdog = live_watchdog(
        terminal,
        recorded.actions(confirmed),
        dispatch,
        || false,
        |_| {},
    );
    watchdog();
    run_the_one_queued(&mut queue).await;
    assert_eq!(recorded.seen(), (vec![unconfirmed_line], vec![]));

    // The watchdog comes first and its credential wait confirms.
    let recorded = Recorded::default();
    let terminal = unclaimed();
    let (dispatch, mut queue) = queued();
    let app = tauri::test::mock_app();
    listen_for_live_report(
        &app,
        terminal.clone(),
        fresh_run(),
        recorded.actions(confirmed),
        dispatch.clone(),
    );
    let watchdog = live_watchdog(
        terminal,
        recorded.actions(confirmed),
        dispatch,
        || true,
        |_| {},
    );
    watchdog();
    run_the_one_queued(&mut queue).await;
    let watchdog_end = (vec![r#"SMOKE-FAIL "watchdog""#.to_string()], vec![1]);
    assert_eq!(recorded.seen(), watchdog_end);
    app.emit_str("smoke-live-result", fresh_report().to_string())
        .unwrap();
    run_the_one_queued(&mut queue).await;
    assert_eq!(recorded.seen(), watchdog_end);
}

// A confirmed hold runs the action, so the listener's exit code is the verdict's.
#[tokio::test(start_paused = true)]
async fn the_listener_exits_zero_for_a_passing_report_and_one_for_a_failing_one() {
    for (payload, code) in [
        (fresh_report().to_string(), 0),
        ("not a report".to_string(), 1),
    ] {
        let recorded = Recorded::default();
        let (dispatch, mut queue) = queued();
        let app = tauri::test::mock_app();
        listen_for_live_report(
            &app,
            unclaimed(),
            fresh_run(),
            recorded.actions(confirmed),
            dispatch,
        );
        app.emit_str("smoke-live-result", payload).unwrap();
        run_the_one_queued(&mut queue).await;
        assert_eq!(recorded.seen().1, vec![code]);
    }
}

// Runs a watchdog whose probe evaluates to `evaluated`, returning what it slept and ended with.
async fn watchdog_run(evaluated: bool) -> (Vec<Duration>, (Vec<String>, Vec<i32>)) {
    let recorded = Recorded::default();
    let (dispatch, mut queue) = queued();
    let slept = Arc::new(Mutex::new(Vec::new()));
    let record = slept.clone();
    let watchdog = live_watchdog(
        unclaimed(),
        recorded.actions(confirmed),
        dispatch,
        move || evaluated,
        move |duration| lock_field(&record).push(duration),
    );
    watchdog();
    run_the_one_queued(&mut queue).await;
    let slept = lock_field(&slept).clone();
    (slept, recorded.seen())
}

#[tokio::test(start_paused = true)]
async fn the_watchdog_gives_the_probe_a_head_start_before_judging_it() {
    let (slept, ended) = watchdog_run(false).await;
    assert_eq!(slept, vec![Duration::from_secs(2)]);
    assert_eq!(
        ended,
        (
            vec![r#"SMOKE-FAIL "probe-eval-failed""#.to_string()],
            vec![1]
        )
    );
}

#[tokio::test(start_paused = true)]
async fn the_watchdog_waits_out_the_run_budget_after_the_head_start() {
    let (slept, ended) = watchdog_run(true).await;
    assert_eq!(
        slept,
        vec![
            Duration::from_secs(2),
            Duration::from_secs(super::SMOKE_LIVE_WATCHDOG_SECS)
        ]
    );
    assert_eq!(
        ended,
        (vec![r#"SMOKE-FAIL "watchdog""#.to_string()], vec![1])
    );
}
