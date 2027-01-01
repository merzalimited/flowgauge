use super::*;
use crate::github::test_support::{
    begin_against, cache_row, ci_cache_body, client, desktop_db_in, device_body, github_app_in,
    other_entry, token_body, usage_list_body, usage_list_entry, usage_list_pull_requests,
    user_route, SteppedClock, ACCESS, DEVICE, DEVICE_CODE, LOGIN, TOKEN, USER_CODE,
};
use crate::test_support::{json_response, scripted_http_server, TempDir, ThreadLogCapture};
use serde_json::{json, Value};

#[test]
fn github_load_line_prints_kind_outcome_and_total() {
    let report = GithubLoadReport {
        kind: GithubLoadKind::Repository,
        outcome: GithubLoadOutcome::Committed,
        total_ms: 5000,
    };
    assert_eq!(
        load_line(&report),
        "github load: kind=repository outcome=committed total_ms=5000"
    );
    let report = GithubLoadReport {
        kind: GithubLoadKind::UsagePullRequests,
        outcome: GithubLoadOutcome::NotCommitted,
        total_ms: 7,
    };
    assert_eq!(
        load_line(&report),
        "github load: kind=usage-pull-requests outcome=not-committed total_ms=7"
    );
}

#[test]
fn github_load_report_names_the_saved_usage_list_kind() {
    let report: GithubLoadReport = serde_json::from_value(json!({
        "kind": "usage-pull-requests-saved",
        "outcome": "committed",
        "totalMs": 12
    }))
    .expect("the saved list kind is a fixed kind");
    assert_eq!(
        load_line(&report),
        "github load: kind=usage-pull-requests-saved outcome=committed total_ms=12"
    );
}

#[test]
fn github_load_report_refuses_any_field_outside_its_list() {
    let mut report = json!({
        "kind": "repository",
        "outcome": "committed",
        "totalMs": 5000
    });
    assert!(serde_json::from_value::<GithubLoadReport>(report.clone()).is_ok());
    report["repository"] = json!("octocat/usage-demo");
    assert!(serde_json::from_value::<GithubLoadReport>(report).is_err());
}

// ---- T5: the byte guard -----------------------------------------------------------------

#[test]
fn no_command_takes_a_host_parameter_and_egress_is_the_fixed_constants() {
    // github.rs and the concern files split from it: a further split adds its file here.
    let production = [
        include_str!("../sign_in.rs"),
        include_str!("../saved_sign_in.rs"),
        include_str!("../requests.rs"),
        include_str!("../usage.rs"),
        include_str!("../engineering.rs"),
        include_str!("../repository.rs"),
        include_str!("../estimate.rs"),
        include_str!("../project.rs"),
        include_str!("../../github.rs"),
        include_str!("../graphql.rs"),
        include_str!("../installations.rs"),
        include_str!("../rest_path.rs"),
        include_str!("../timelines.rs"),
        include_str!("../checks.rs"),
        include_str!("../commands.rs"),
    ]
    .map(|file| file.split("#[cfg(test)]").next().unwrap())
    .join("\n");
    let mut signatures = 0;
    for (i, _) in production.match_indices("#[tauri::command]\n") {
        let rest = &production[i..];
        let open = rest.find('(').expect("a command has a parameter list");
        let close = rest[open..]
            .find(')')
            .expect("a command parameter list closes");
        let name = rest[..open].rsplit("fn ").next().unwrap().trim();
        let params = rest[open..open + close].to_ascii_lowercase();
        for forbidden in ["host", "endpoint", "url", "base", "path"] {
            assert!(
                !params.contains(forbidden),
                "command `{name}` parameters name `{forbidden}`: {params}"
            );
        }
        signatures += 1;
    }
    assert_eq!(
        signatures, 23,
        "sign-in, the saved sign-in retry, Project, Project merged read, Project review read, Project CI read, CI retry, repository inventory/single/aggregate read, repository estimate, repository merged read, repository CI read, review read, Usage PR, the saved Usage PR list lookup and the load timing report commands"
    );
    assert!(production.contains("\"https://github.com\""));
    assert!(production.contains("\"https://api.github.com\""));
    assert!(production.contains("\"/login/device/code\""));
    assert!(production.contains("\"/login/oauth/access_token\""));
    assert!(production.contains("\"/user\""));
    // A refresh goes to the fixed login host and nowhere a caller names.
    assert!(production.contains("refresh_base: LOGIN_BASE"));
    // The Project read adds ONE endpoint and no transport: the fixed GraphQL path, named
    // once as a constant and only ever joined to API_BASE. A second mention in production code
    // would be a second route, so there is exactly one, and it is that constant.
    let named: Vec<&str> = production
        .lines()
        .filter(|l| l.contains("\"/graphql\"") && !l.trim_start().starts_with("//"))
        .collect();
    assert_eq!(
        named,
        vec!["const GRAPHQL_PATH: &str = \"/graphql\";"],
        "the GraphQL endpoint is one constant and nothing else"
    );
    assert!(
        production.contains("{api_base}{GRAPHQL_PATH}"),
        "and every request to it is built from API_BASE"
    );
    // The CI evidence adds five endpoints and one REST transport: the installations path, and
    // a repository's workflow runs, pull request commits, commit check runs and commit
    // statuses under the repos path; the change evidence adds a repository's deployments and
    // closed pull requests there. Each is named once in `rest_path`, reaching a request only
    // through rest_get, or for the CI evidence through rest_send, which rest_get calls. Both take
    // nothing but a `RestPath` and join it to API_BASE.
    let paths: Vec<&str> = production
        .lines()
        .map(str::trim_start)
        .filter(|l| l.starts_with("const ") && l.contains("_PATH: &str"))
        .collect();
    assert_eq!(
        paths,
        vec![
            "const DEVICE_CODE_PATH: &str = \"/login/device/code\";",
            "const ACCESS_TOKEN_PATH: &str = \"/login/oauth/access_token\";",
            "const USER_PATH: &str = \"/user\";",
            "const GRAPHQL_PATH: &str = \"/graphql\";",
            "const INSTALLATIONS_PATH: &str = \"/user/installations\";",
            "const REPOS_PATH: &str = \"/repos\";",
            "const RATE_LIMIT_PATH: &str = \"/rate_limit\";",
        ],
        "the egress is these seven paths and no other"
    );
    let code = || {
        production
            .lines()
            .map(str::trim)
            .filter(|l| !l.starts_with("//") && !l.starts_with("const "))
    };
    assert_eq!(
        code().filter(|l| l.contains("REPOS_PATH")).collect::<Vec<_>>(),
        vec!["(valid_login(owner) && name_ok).then(|| Self(format!(\"{REPOS_PATH}/{owner}/{name}\")))"],
        "a repository path is built once, from a checked owner and name"
    );
    assert_eq!(
        code()
            .filter(|l| [
                "/actions/",
                "/pulls/",
                "/commits/",
                "check-runs",
                "/statuses",
                "/deployments",
                "/pulls?"
            ]
            .iter()
            .any(|shape| l.contains(shape)))
            .collect::<Vec<_>>(),
        vec![
            "\"{}/actions/runs?branch={}{created}&per_page=100&page={page}\",",
            "\"{}/pulls/{number}/commits?per_page=100&page={page}\",",
            "\"{}/commits/{}/check-runs?filter=all&per_page=100&page={page}\",",
            "\"{}/commits/{}/statuses?per_page=100&page={page}\",",
            "RestPath(format!(\"{}/deployments?per_page=100&page={page}\", self.0))",
            "\"{}/pulls?state=closed&sort=created&direction=desc&per_page=100&page={page}\",",
        ],
        "and the four CI evidence endpoints and the two change lead time lists are six shapes \
             under it, paged by number"
    );
    // Neither a run's jobs, attempts, output or files, a check run's line notes, the combined
    // status view, a repository's contents, a pull request's files, nor a merge commit object
    // is read, in code or in a comment.
    for never in [
        "/jobs",
        "/attempts",
        "filter=latest",
        "/logs",
        "/artifacts",
        "/annotations",
        "/status?",
        "/contents",
        "/files",
        "mergeCommit",
    ] {
        assert!(
            !production.contains(never),
            "no evidence read asks for {never}"
        );
    }
    let installations: Vec<&str> = production
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("installations\"") || l.contains("INSTALLATIONS_PATH"))
        .filter(|l| !l.starts_with("//") && !l.starts_with("const "))
        .collect();
    assert_eq!(
        installations,
        vec![
            "let installations = body[\"installations\"]",
            "ctx.report(\"installations\", ids.len() as u64, expected);",
            "RestPath(format!(\"{INSTALLATIONS_PATH}?per_page=100&page={page}\"))",
            "\"{INSTALLATIONS_PATH}/{installation_id}/repositories?per_page=100&page={page}\"",
        ],
        "installation collection and progress use fixed names; both inventory paths are paged locally"
    );
    // A `.get("key")` with a literal is a JSON lookup; any other `.get(` or `.post(` is read
    // as a request.
    let requests: Vec<&str> = production
        .lines()
        .map(str::trim)
        .filter(|l| {
            (l.starts_with(".get(") && !l.starts_with(".get(\"")) || l.starts_with(".post(")
        })
        .collect();
    assert_eq!(
        requests,
        vec![
            ".post(format!(\"{base}{path}\"))",
            ".get(format!(\"{api_base}{USER_PATH}\"))",
            ".post(format!(\"{api_base}{GRAPHQL_PATH}\"))",
            ".get(format!(\"{api_base}{path}\"))",
        ],
        "every request joins a base to a path, and there are four places that send one"
    );
    let rest_callers: Vec<&str> = production
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("rest_get(") && !l.starts_with("pub(super) async fn rest_get("))
        .collect();
    assert_eq!(
        rest_callers,
        vec![
            "let (status, headers, body) = rest_get(ctx, &rest_path::rate_limit()).await?;",
            "let (status, headers, body) = rest_get(ctx, &repo_path.metadata()).await?;",
            "let (status, headers, body) = rest_get(ctx, &rest_path::installations(page)).await?;",
            "let (status, headers, body) = rest_get(ctx, &path).await?;",
            "let (status, headers, body) = match rest_get(ctx, &path).await {",
        ],
        "inventory, Usage metadata, aggregate rate status and existing evidence reads use rest_get"
    );
    let rest_senders: Vec<&str> = production
        .lines()
        .map(str::trim)
        .filter(|l| l.contains("rest_send(") && !l.starts_with("pub(super) async fn rest_send("))
        .collect();
    assert_eq!(
        rest_senders,
        vec![
            "let (status, headers, body) = rest_send(ctx, path).await?;",
            "let sent = rest_send(self.ctx, path).await;",
        ],
        "rest_get and the repository CI reader, which waits out a limit between sends, are the only callers of rest_send"
    );
    assert_eq!(
        code()
            .filter(|line| line.contains("RATE_LIMIT_PATH"))
            .collect::<Vec<_>>(),
        vec!["RestPath(RATE_LIMIT_PATH.to_string())"],
        "the new rate-status route has exactly one fixed path builder"
    );
    assert_eq!(
        include_str!("../../main.rs")
            .matches("github::github_repositories_fetch,")
            .count(),
        1,
        "the aggregate command is registered exactly once"
    );
    assert_eq!(
        include_str!("../../main.rs")
            .matches("github::github_engineering_flow_fetch,")
            .count(),
        1,
        "the engineering flow read command is registered exactly once"
    );
    assert_eq!(
        include_str!("../../main.rs")
            .matches("github::github_project_engineering_fetch,")
            .count(),
        1,
        "the Project's engineering flow read command is registered exactly once"
    );
    assert_eq!(
        include_str!("../../main.rs")
            .matches("github::github_repository_estimate,")
            .count(),
        1,
        "the repository estimate command is registered exactly once"
    );
    // No other host: every "https://" literal in production code is one of the two bases.
    for (i, _) in production.match_indices("\"https://") {
        let end = production[i + 1..].find('"').map(|e| i + 1 + e).unwrap();
        let lit = &production[i + 1..end];
        let host = lit
            .trim_start_matches("https://")
            .split('/')
            .next()
            .unwrap();
        assert!(
            host == "github.com" || host == "api.github.com",
            "unexpected host literal {lit}"
        );
    }
    // Every command that reads or saves a cache names the one database.
    let commands = include_str!("../commands.rs");
    for name in [
        "github_usage_pull_requests",
        "github_usage_saved_pull_requests",
        "github_project_ci_fetch",
        "github_ci_retry",
        "github_repository_ci_fetch",
    ] {
        let start = [format!("fn {name}("), format!("fn {name}<")]
            .iter()
            .find_map(|signature| commands.find(signature))
            .unwrap_or_else(|| panic!("no command {name}"));
        let body = &commands[start..];
        let body = &body[..body.find("\n}\n").expect("a command body closes")];
        assert!(
            body.contains("desktop_db_file(&app).as_deref()"),
            "{name} does not pass the database path"
        );
    }
}

// ---- T6: nothing secret in the diagnostics log -----------------------------------------

#[tokio::test]
async fn log_lines_never_carry_the_token_codes_or_login() {
    let capture = ThreadLogCapture::start();
    let server = scripted_http_server(vec![
        (DEVICE.into(), json_response(200, &device_body(1))),
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);
    let state = GithubSession::default();
    let begin = begin_against(&server, &state).await;
    log::info!(
        "{}",
        event_line("github device begin", &begin_detail(&begin))
    );
    let wait = device_wait_impl(
        &client(),
        &server.base,
        &server.base,
        &state,
        &SteppedClock::new(),
    )
    .await;
    log::info!(
        "{}",
        event_line("github device wait", &connected_detail(&wait))
    );
    let check = check_impl(&client(), &server.base, &state).await;
    log::info!("{}", event_line("github check", &connected_detail(&check)));
    assert!(begin.is_ok() && wait.is_ok() && check.is_ok());
    let lines = capture.lines();
    assert!(lines.len() >= 3, "the three operations logged: {lines:?}");
    for line in &lines {
        for secret in [TOKEN, DEVICE_CODE, USER_CODE, LOGIN] {
            assert!(!line.contains(secret), "log line carries {secret}: {line}");
        }
    }
}

// ---- The saved data, through the app's own start and commands ---------------------------

// Mutations: point `desktop_db_file` at another name; join another name in `disconnect_impl`.
#[tokio::test]
async fn the_desktop_app_imports_shows_and_disconnects_github_data() {
    let tmp = TempDir::new("desktop-app-saved-data");
    let path = desktop_db_in(&tmp);
    let list = usage_list_body(LOGIN, json!({ "R_USAGE": usage_list_entry() }));
    let verdicts = ci_cache_body(LOGIN, &[], json!({ "PR_81": other_entry() }));
    let legacy = [
        ("usage_list", "github-usage-pull-request-list.json", list),
        ("ci", "github-ci-cache.json", verdicts),
    ]
    .map(|(name, file, body)| (name, tmp.0.join(file), serde_json::to_vec(&body).unwrap()));
    for (_, file, saved) in &legacy {
        std::fs::write(file, saved).unwrap();
    }

    let app = github_app_in(&tmp.0);
    start_saved_data(app.handle());
    for (name, _, saved) in &legacy {
        assert!(
            cache_row(&path, name).as_ref() == Some(saved),
            "the start imports the {name} file"
        );
    }

    let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .expect("the main window builds");
    let url = if cfg!(windows) {
        "http://tauri.localhost/"
    } else {
        "tauri://localhost/"
    };
    let call = |cmd: &str, body: Value| -> Value {
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: cmd.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .unwrap_or_else(|refusal| panic!("{cmd} is refused: {refusal}"))
        .deserialize()
        .expect("the body is JSON")
    };
    let assert_shown = |when: &str| {
        let saved = call(
            "github_usage_saved_pull_requests",
            json!({ "repository": "octocat/usage-demo" }),
        );
        assert_eq!(saved["login"], LOGIN, "{when}");
        assert_eq!(
            saved["read"]["pullRequests"],
            usage_list_pull_requests(),
            "{when}"
        );
    };
    assert_shown("before any sign-in");

    let server = scripted_http_server(vec![
        (DEVICE.into(), json_response(200, &device_body(1))),
        (ACCESS.into(), json_response(200, &token_body())),
        user_route(),
    ]);
    let state = app.state::<GithubSession>();
    begin_against(&server, &state)
        .await
        .expect("the sign-in begins");
    let connected = device_wait_impl(
        &client(),
        &server.base,
        &server.base,
        &state,
        &SteppedClock::new(),
    )
    .await;
    assert!(connected.is_ok(), "{:?}", connected.err());
    assert_shown("signed in under the same login");

    let disconnected = call("github_disconnect", json!({}));
    assert_eq!(disconnected["unremoved"], json!([]));
    for (name, file, _) in &legacy {
        assert!(
            cache_row(&path, name).is_none(),
            "Disconnect clears the {name} row"
        );
        assert!(!file.exists(), "and deletes {}", file.display());
    }
}
