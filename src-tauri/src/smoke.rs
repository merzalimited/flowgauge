// The shell's opt-in smoke beacon
// (FLOWGAUGE_SMOKE=1) is the real-webview acceptance check. The OS webview
// (WKWebView here) is not Chromium, so the Playwright suite cannot prove the shell
// works — this beacon is the only thing that does. It probes
// the booted page (library globals alive under the CSP, the sample-CSV path
// parses and renders, usage_extent's answer, the state the Usage view reaches, and the disconnected
// GitHub PR command),
// emits the result over the core event channel, prints one SMOKE-RESULT line
// to stdout and exits 0 when the Usage and GitHub command checks reach an accepted outcome, or prints a
// SMOKE-FAIL line naming the failed condition and exits 1; any failure to report within the watchdog window
// exits 1 instead of hanging a scripted run. Run it:
//   FLOWGAUGE_SMOKE=1 npx --yes @tauri-apps/cli@^2 dev   (a DEBUG build)
// The beacon is COMPILE-GATED to debug builds (#[cfg(debug_assertions)]) so it is physically
// ABSENT from the release binary. A `smoke-result` event is spoofable by page JS — keeping the
// listener (which can force exit(0) / inject into the parsed stdout line) and the window.eval out
// of the shipped product is the OWASP-M10 "no test hooks in production" posture. The smoke gate
// runs against the `tauri dev` (debug) build, which IS debug_assertions-on, so the workflow above
// is unchanged; only `tauri build` (release) drops the beacon — the intent.

#[cfg(debug_assertions)]
use futures_util::future::BoxFuture;
#[cfg(debug_assertions)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(debug_assertions)]
use std::sync::Arc;
#[cfg(debug_assertions)]
use std::time::Duration;

// The probe self-synchronises: it polls until the page and the four inlined libs
// are actually ready (up to PROBE_READY_MS) instead of trusting a fixed boot
// delay — the libs ship inline (no CDN fetch), so this is pure boot timing.
// If readiness never arrives it still emits whatever it saw, so the Rust side
// can print a diagnosable result rather than time out silently.
#[cfg(debug_assertions)]
const SMOKE_PROBE_JS: &str = concat!(
    include_str!("smoke/usage_view_state.js"),
    r#"
(async () => {
  const PROBE_READY_MS = 20000;
  const ready = () =>
    document.readyState === 'complete' &&
    typeof Chart !== 'undefined' && typeof Papa !== 'undefined' &&
    typeof Dexie !== 'undefined' && typeof loadSampleData === 'function';
  const start = Date.now();
  // A step boundary printed as a SMOKE-PROGRESS line as it happens, so a wedged step is named even
  // when no smoke-result ever lands. Not awaited: a stuck emit must not stall the probe itself.
  const progress = (step, detail) =>
    window.__TAURI__.event.emit('smoke-progress', { step, ms: Date.now() - start, ...detail });
  while (!ready() && Date.now() - start < PROBE_READY_MS) {
    await new Promise(r => setTimeout(r, 250));
  }
  const result = {
    readyAfterMs: Date.now() - start,
    chart: typeof Chart,
    papa: typeof Papa,
    dexie: typeof Dexie,
    tauriGlobal: !!window.__TAURI__,
    protocol: location.protocol,
  };
  try {
    // The app's own sample-data path: fetches fixtures/jira_demo_showcase.csv
    // relative to the page and runs it through parseCSVFromText — the same
    // entry point an upload uses, so this exercises parse + render for real.
    await loadSampleData();
    await new Promise(r => setTimeout(r, 1500));
    result.rows = (() => { try { return state.rows.length; } catch { return -1; } })();
    const kpi = document.getElementById('kpiRow');
    result.kpiTiles = kpi ? kpi.children.length : -1;
    result.canvases = document.querySelectorAll('canvas').length;
    result.fileStatus = (document.getElementById('fileStatus') || {}).textContent || null;
  } catch (e) {
    result.error = String((e && e.message) || e);
  }
  progress('sample-done');
  try {
    const onProgress = new window.__TAURI__.core.Channel();
    await window.__TAURI__.core.invoke('github_usage_pull_requests', {
      installationId: 1, repositoryId: 'R_USAGE_SMOKE', onProgress
    });
    result.githubUsagePullRequests = { unexpectedSuccess: true };
  } catch (e) {
    result.githubUsagePullRequests = { error: e?.kind ?? String(e) };
  }
  // The usage store's extent and the Usage view, each under its own keys so a failure here never
  // hides the results above. Only types, counts and state names are recorded, never store text.
  // usage_extent's rejections are named kinds (no-usage-file, busy, usage-file-corrupt, io) and carry
  // no path; a rejection that is not one is recorded by its text.
  // The startup regenerate holds the lock usage_extent shares, and its length follows the history, so
  // the probe never waits it out: it records whether one is running. usageRegenerate
  // (src/script/01c-usage-file.js) disables the panel's Regenerate button for exactly the life of a
  // run, nothing else touches it, and nothing in this smoke starts one, so a disabled button here
  // is the startup regenerate.
  const regenerateRunning = document.getElementById('usageRegenerateBtn')?.disabled === true;
  progress('usage-read-start');
  try {
    // Page opens start at 1, so open 0 is never one the view's report claims.
    const answer = await window.__TAURI__.core.invoke('usage_extent', { open: 0 });
    result.usageExtent = {
      type: Object.prototype.toString.call(answer),
      turns: typeof answer?.turns === 'number' ? answer.turns : null,
    };
  } catch (e) {
    result.usageExtent = { error: e?.kind ?? String(e), regenerateRunning };
  }
  progress('usage-read-done', result.usageExtent);
  try {
    // The Usage tab's own click, so the view reads the store as a user's open does. A failure
    // kind is read from state.usage.unreadable; the view marks no kind in the DOM.
    // A view still waiting on a busy read shows USAGE_WAITING in its status line, which reads as `waiting`, not `pending`.
    // `waiting` and `mounting` (tiles or the empty-range message present while #usageView is aria-busy) are not settled: the poll keeps going and
    // reports one only if the budget runs out. usageSmokeViewState (smoke/usage_view_state.js) reads the state.
    progress('usage-view-click');
    document.querySelector('#tabStrip button[data-tab="usage"]').click();
    const USAGE_VIEW_MS = 45000;
    const viewStart = Date.now();
    let seen = usageSmokeViewState();
    while ((!seen || seen.state === 'waiting' || seen.state === 'mounting') && Date.now() - viewStart < USAGE_VIEW_MS) {
      await new Promise(r => setTimeout(r, 250));
      seen = usageSmokeViewState();
    }
    result.usageView = seen || { state: 'pending', tiles: 0 };
  } catch (e) {
    result.usageView = { error: String((e && e.message) || e) };
  }
  progress('usage-view-settled', result.usageView);
  // If emit itself fails there is no reporting channel left — the Rust
  // watchdog turns that silence into exit 1.
  window.__TAURI__.event.emit('smoke-result', result);
})();
"#
);

// Probe readiness budget (20s) + sample parse/render (1.5s settle plus the render) + the Usage
// view poll (45s) = 66.5s plus the render and the reads, inside 85s. If no smoke-result lands
// inside this window, something is genuinely wedged.
#[cfg(debug_assertions)]
const SMOKE_WATCHDOG_SECS: u64 = 85;

// Install the opt-in smoke beacon. Debug builds ONLY (see the module header); gated on
// FLOWGAUGE_SMOKE=1 so a normal `tauri dev` run is unaffected. The Listener/Manager imports are
// function-local so they don't read as unused in the release build where this is compiled out.
#[cfg(debug_assertions)]
pub(super) fn install_smoke_beacon(app: &tauri::App, live_run: Option<LiveRun>) {
    use tauri::{Listener, Manager};
    if std::env::var("FLOWGAUGE_SMOKE").as_deref() != Ok("1") {
        return;
    }
    // The static capabilities grant the page no emit; the probe's result and progress events need it,
    // so a smoke run adds it at runtime and a normal run never holds it.
    if let Err(e) = app.add_capability(
        tauri::ipc::CapabilityBuilder::new("smoke-beacon")
            .window("main")
            .permission("core:event:allow-emit"),
    ) {
        eprintln!("SMOKE-ERROR smoke capability failed: {e}");
        std::process::exit(1);
    }
    if let Some(run) = live_run {
        install_live_probe(app, run);
        return;
    }
    let handle = app.handle().clone();
    app.listen_any("smoke-result", move |event| {
        println!("SMOKE-RESULT {}", event.payload());
        let verdict = serde_json::from_str(event.payload())
            .map_err(|e| format!("unparseable payload: {e}"))
            .and_then(|payload| usage_smoke_verdict(&payload));
        match verdict {
            Ok(()) => handle.exit(0),
            Err(reason) => {
                println!("SMOKE-FAIL {reason}");
                // The graceful exit's code does not survive `tauri dev`, so fail the process directly.
                std::process::exit(1);
            }
        }
    });
    // Step boundaries only; the watchdog below still decides the exit when no result lands.
    app.listen_any("smoke-progress", |event| {
        println!("SMOKE-PROGRESS {}", event.payload());
    });
    let window = app
        .get_webview_window("main")
        .expect("main window should exist");
    std::thread::spawn(move || {
        // Brief head start for the webview to exist; the probe
        // itself polls for page/library readiness from there.
        std::thread::sleep(std::time::Duration::from_secs(2));
        if let Err(e) = window.eval(SMOKE_PROBE_JS) {
            // A panic here would only kill THIS thread, leaving
            // the app running with no listener ever fired — fail
            // the whole process instead.
            eprintln!("SMOKE-ERROR probe eval failed: {e}");
            std::process::exit(1);
        }
        std::thread::sleep(std::time::Duration::from_secs(SMOKE_WATCHDOG_SECS));
        eprintln!("SMOKE-ERROR no smoke-result within {SMOKE_WATCHDOG_SECS}s");
        std::process::exit(1);
    });
}

// A live run's whole budget: both startup restores, the load and every follow-up read.
#[cfg(debug_assertions)]
const SMOKE_LIVE_WATCHDOG_SECS: u64 = 1800;

// How long a live run's end waits, for Jira and then for GitHub, to confirm that no credential
// write is running or owed.
#[cfg(debug_assertions)]
const CREDENTIAL_DRAIN_SECS: u64 = 120;

// The live run's probe and its one end: the report, judged by live_verdict, or the watchdog,
// whichever comes first. The end prints and exits holding every credential write of both
// sessions, so the exit cuts off no restore, renewal or save.
#[cfg(debug_assertions)]
fn install_live_probe(app: &tauri::App, run: LiveRun) {
    use crate::github::GithubSession;
    use crate::jira::JiraSession;
    use tauri::Manager;
    let script = live_probe_js(&run);
    let handle = app.handle().clone();
    let actions = LiveActions {
        hold: Arc::new(move |action| {
            let handle = handle.clone();
            Box::pin(async move {
                let limit = Duration::from_secs(CREDENTIAL_DRAIN_SECS);
                let jira = handle.state::<JiraSession>();
                let github = handle.state::<GithubSession>();
                jira.with_credential_writes_held(limit, || {
                    github.with_credential_writes_held(limit, action)
                })
                .await
                .flatten()
                .is_some()
            })
        }),
        print: Arc::new(|line| println!("{line}")),
        // The graceful exit's code does not survive `tauri dev`, so the process exits directly.
        exit: Arc::new(|code| std::process::exit(code)),
    };
    let terminal = Arc::new(Terminal {
        claimed: AtomicBool::new(false),
    });
    listen_for_live_report(
        app,
        terminal.clone(),
        run,
        actions.clone(),
        Arc::new(|future| {
            tauri::async_runtime::spawn(future);
        }),
    );
    let window = app
        .get_webview_window("main")
        .expect("main window should exist");
    std::thread::spawn(live_watchdog(
        terminal,
        actions,
        Arc::new(tauri::async_runtime::block_on),
        move || window.eval(&script).is_ok(),
        std::thread::sleep,
    ));
}

// A live run's one terminal decision, taken by whichever of the report and the watchdog claims it
// first.
#[cfg(debug_assertions)]
pub(super) struct Terminal {
    claimed: AtomicBool,
}

// What a live run's end does: `hold` runs an action with every credential write held and yields
// whether it could, `print` writes a stdout line and `exit` ends the process.
#[cfg(debug_assertions)]
#[derive(Clone)]
pub(super) struct LiveActions {
    // The one use of this callback shape; an alias would only move it.
    #[allow(clippy::type_complexity)]
    hold: Arc<dyn Fn(Box<dyn FnOnce() + Send>) -> BoxFuture<'static, bool> + Send + Sync>,
    print: Arc<dyn Fn(&str) + Send + Sync>,
    exit: Arc<dyn Fn(i32) + Send + Sync>,
}

// Runs a future to its end: spawned from the report listener, blocked on by the watchdog thread.
#[cfg(debug_assertions)]
pub(super) type Dispatch = Arc<dyn Fn(BoxFuture<'static, ()>) + Send + Sync>;

#[cfg(debug_assertions)]
impl Terminal {
    // Only the first caller acts: it prints `line` and exits with `code` inside the credential
    // hold or, when the hold cannot be confirmed, prints the unconfirmed failure and leaves the
    // app open.
    pub(super) async fn finish(&self, line: String, code: i32, actions: &LiveActions) {
        if self.claimed.swap(true, Ordering::SeqCst) {
            return;
        }
        let (print, exit) = (actions.print.clone(), actions.exit.clone());
        let held = (actions.hold)(Box::new(move || {
            print(&line);
            exit(code);
        }))
        .await;
        if !held {
            (actions.print)(&live_line(&Err("credential-save-unconfirmed".to_string())));
        }
    }
}

// Registers the one-shot report listener, which judges the report and dispatches the run's end;
// it prints and exits nothing itself.
#[cfg(debug_assertions)]
pub(super) fn listen_for_live_report<R: tauri::Runtime>(
    app: &impl tauri::Listener<R>,
    terminal: Arc<Terminal>,
    run: LiveRun,
    actions: LiveActions,
    dispatch: Dispatch,
) {
    app.once_any("smoke-live-result", move |event| {
        let verdict = live_verdict(&run, event.payload());
        let code = if verdict.is_ok() { 0 } else { 1 };
        let line = live_line(&verdict);
        dispatch(Box::pin(async move {
            terminal.finish(line, code, &actions).await
        }));
    });
}

// The watchdog thread's body: after a head start it evaluates the probe, then waits out the run's
// budget; a failed evaluation or the budget's end runs the run's end with a failure.
#[cfg(debug_assertions)]
pub(super) fn live_watchdog(
    terminal: Arc<Terminal>,
    actions: LiveActions,
    run_to_end: Dispatch,
    eval: impl FnOnce() -> bool + Send + 'static,
    sleep: impl Fn(Duration) + Send + 'static,
) -> impl FnOnce() + Send + 'static {
    move || {
        sleep(Duration::from_secs(2));
        let reason = if eval() {
            sleep(Duration::from_secs(SMOKE_LIVE_WATCHDOG_SECS));
            "watchdog"
        } else {
            "probe-eval-failed"
        };
        let line = live_line(&Err(reason.to_string()));
        run_to_end(Box::pin(
            async move { terminal.finish(line, 1, &actions).await },
        ));
    }
}

// A live run's window uses a private page store, so no source the installed app remembers loads at
// launch and the timed load leaves that app's remembered source alone.
#[cfg(debug_assertions)]
pub(super) fn live_window_config(
    config: &tauri::utils::config::WindowConfig,
    run: Option<&LiveRun>,
) -> tauri::utils::config::WindowConfig {
    let mut config = config.clone();
    if run.is_some() {
        config.incognito = true;
    }
    config
}

// The probe's target as the page reads it: serialized, never formatted, so any address is a literal.
#[cfg(debug_assertions)]
#[derive(serde::Serialize)]
#[serde(tag = "source", rename_all = "kebab-case")]
enum ProbeTarget<'a> {
    Jira {
        site: &'a str,
        project: &'a str,
        #[serde(rename = "boardId")]
        board_id: Option<u64>,
    },
    GithubProject {
        address: &'a str,
    },
    GithubRepository {
        #[serde(rename = "nameWithOwner")]
        name_with_owner: String,
    },
}

// The page script a live run evaluates: the interval, the probe, then the call with the run's target.
#[cfg(debug_assertions)]
pub(super) fn live_probe_js(run: &LiveRun) -> String {
    let target = match run {
        LiveRun::Jira {
            site,
            project,
            board_id,
        } => ProbeTarget::Jira {
            site,
            project,
            board_id: *board_id,
        },
        LiveRun::GithubProject { address } => ProbeTarget::GithubProject { address },
        LiveRun::GithubRepository { owner, name } => ProbeTarget::GithubRepository {
            name_with_owner: format!("{owner}/{name}"),
        },
    };
    let target = serde_json::to_string(&target).expect("a probe target serializes");
    format!(
        "{}\n{}\nrunLiveProbe({target});",
        include_str!("smoke/settle_and_time.js"),
        include_str!("smoke/live_probe.js")
    )
}

// View states that follow a usage_extent that answered the store.
#[cfg(debug_assertions)]
const READ_VIEW_STATES: [&str; 3] = ["figures", "empty-range", "no-turns"];

// Judges the Usage and GitHub command checks in a smoke-result payload. The disconnected GitHub
// PR command must reject with not-connected. Usage accepts the store's extent with a Turn count,
// with figures, empty-range or no-turns, or no usage file when the view says so. A busy answer passes only while the start-up regenerate
// runs, and only with a settled view; a waiting or mounting view fails in every branch. Judged here because the page JS is the thing under test.
#[cfg(debug_assertions)]
fn usage_smoke_verdict(payload: &serde_json::Value) -> Result<(), String> {
    if payload["githubUsagePullRequests"]["error"].as_str() != Some("not-connected") {
        return Err("githubUsagePullRequests did not reject with not-connected".to_string());
    }
    let read = &payload["usageExtent"];
    let view = &payload["usageView"];
    if let Some(error) = view["error"].as_str() {
        return Err(format!("usageView.error {error}"));
    }
    let view_state = view["state"].as_str().ok_or("usageView.state missing")?;
    let answered_store =
        read["type"].as_str() == Some("[object Object]") && read["turns"].is_number();
    if answered_store {
        return if READ_VIEW_STATES.contains(&view_state) {
            Ok(())
        } else {
            Err(format!(
                "usageView.state {view_state} after usage_extent answered the store"
            ))
        };
    }
    match read["error"].as_str() {
        Some("no-usage-file") if view_state == "no-usage-file" => Ok(()),
        Some("no-usage-file") => Err(format!(
            "usageView.state {view_state} after usage_extent answered no-usage-file"
        )),
        Some("busy") if read["regenerateRunning"].as_bool() == Some(true) => {
            if READ_VIEW_STATES.contains(&view_state) {
                Ok(())
            } else {
                Err(format!(
                    "usageView.state {view_state} after usage_extent answered busy during the startup regenerate"
                ))
            }
        }
        Some(error) => Err(format!("usageExtent.error {error}")),
        None => Err(format!("usageExtent.type {}", read["type"])),
    }
}

// A live timing run's target, validated before any window exists so the address that is checked,
// dispatched and compared is one string.
#[cfg(debug_assertions)]
#[derive(Debug)]
pub(super) enum LiveRun {
    Jira {
        site: String,
        project: String,
        board_id: Option<u64>,
    },
    GithubProject {
        address: String,
    },
    GithubRepository {
        owner: String,
        name: String,
    },
}

#[cfg(debug_assertions)]
const LIVE_REFUSAL: &str = "FLOWGAUGE_SMOKE_LIVE is not jira:<site>/<KEY>[/<board id>], github-project:<address> or github-repository:<owner>/<name>";

// JavaScript's largest exact integer: a board id above it cannot cross the page boundary intact.
#[cfg(debug_assertions)]
const MAX_BOARD_ID: u64 = 9_007_199_254_740_991;

#[cfg(debug_assertions)]
fn jira_target(target: &str) -> Option<LiveRun> {
    let mut parts = target.split('/');
    let (site, project) = (parts.next()?, parts.next()?);
    let board = parts.next();
    if parts.next().is_some() {
        return None;
    }
    let site_ok = crate::jira::valid_site(site);
    let project_ok = (1..=255).contains(&project.len())
        && project.starts_with(|c: char| c.is_ascii_uppercase())
        && project
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    let board_id = match board {
        None => None,
        Some(id) if id.bytes().all(|b| b.is_ascii_digit()) => Some(
            id.parse::<u64>()
                .ok()
                .filter(|n| (1..=MAX_BOARD_ID).contains(n))?,
        ),
        Some(_) => return None,
    };
    (site_ok && project_ok).then(|| LiveRun::Jira {
        site: site.to_string(),
        project: project.to_string(),
        board_id,
    })
}

#[cfg(debug_assertions)]
fn repository_target(target: &str) -> Option<LiveRun> {
    let (owner, name) = target.split_once('/')?;
    let owner_ok = (1..=39).contains(&owner.len())
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-');
    let name_ok = (1..=100).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    (owner_ok && name_ok).then(|| LiveRun::GithubRepository {
        owner: owner.to_string(),
        name: name.to_string(),
    })
}

// An unset variable is no live run; any other value is accepted whole or refused with one fixed
// text that never echoes the value.
#[cfg(debug_assertions)]
pub(super) fn live_run(value: Option<std::ffi::OsString>) -> Result<Option<LiveRun>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let parsed = value.to_str().and_then(|text| {
        let (kind, target) = text.split_once(':')?;
        if target.trim() != target {
            return None;
        }
        match kind {
            "jira" => jira_target(target),
            "github-project" => {
                crate::github::project::is_project_address(target).then(|| LiveRun::GithubProject {
                    address: target.to_string(),
                })
            }
            "github-repository" => repository_target(target),
            _ => None,
        }
    });
    parsed.map(Some).ok_or_else(|| LIVE_REFUSAL.to_string())
}

#[cfg(debug_assertions)]
#[derive(Debug, serde::Deserialize, serde::Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub(super) enum LiveSource {
    Jira,
    GithubProject,
    GithubRepository,
}

#[cfg(debug_assertions)]
#[derive(Debug, serde::Deserialize, serde::Serialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub(super) enum JiraMode {
    Board,
    Project,
}

#[cfg(debug_assertions)]
#[derive(Debug, serde::Deserialize, serde::Serialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub(super) enum LiveFailure {
    NoBridge,
    SignInTimeout,
    Busy,
    BoardIdNeeded,
    RepositoryNotGranted,
    RepositoryListUnavailable,
    RepositoryAmbiguous,
    JiraSiteDiffers,
    LoadThrew,
    SettleTimeout,
}

#[cfg(debug_assertions)]
impl LiveFailure {
    fn name(self) -> &'static str {
        match self {
            Self::NoBridge => "no-bridge",
            Self::SignInTimeout => "sign-in-timeout",
            Self::Busy => "busy",
            Self::BoardIdNeeded => "board-id-needed",
            Self::RepositoryNotGranted => "repository-not-granted",
            Self::RepositoryListUnavailable => "repository-list-unavailable",
            Self::RepositoryAmbiguous => "repository-ambiguous",
            Self::JiraSiteDiffers => "jira-site-differs",
            Self::LoadThrew => "load-threw",
            Self::SettleTimeout => "settle-timeout",
        }
    }
}

// The probe's typed report. Every field is a number, flag or fixed name: no board, site, account
// or repository text can leave, and an unknown field refuses the whole report.
#[cfg(debug_assertions)]
#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct LiveReport {
    source: LiveSource,
    failure: Option<LiveFailure>,
    jira_mode: Option<JiraMode>,
    ready_after_ms: u32,
    rows_at_start: u32,
    kpi_tiles_at_start: u32,
    fresh_ingests: u32,
    other_ingests: u32,
    partial: bool,
    target_matched: bool,
    started_at: f64,
    settled_at: f64,
    shown_at: f64,
    load_ms: u64,
    issues: u32,
    kpi_tiles: u32,
    canvases: u32,
}

// Judges a probe report against the run. Each reason is fixed text and never holds report text.
#[cfg(debug_assertions)]
pub(super) fn live_verdict(run: &LiveRun, raw: &str) -> Result<LiveReport, String> {
    let report: LiveReport =
        serde_json::from_str(raw).map_err(|_| "malformed report".to_string())?;
    let reject = |reason: &str| Err(reason.to_string());
    if let Some(failure) = report.failure {
        return reject(failure.name());
    }
    let (source, board_id) = match run {
        LiveRun::Jira { board_id, .. } => (LiveSource::Jira, *board_id),
        LiveRun::GithubProject { .. } => (LiveSource::GithubProject, None),
        LiveRun::GithubRepository { .. } => (LiveSource::GithubRepository, None),
    };
    if report.source != source {
        return reject("source differs from the run");
    }
    match (source, report.jira_mode) {
        (LiveSource::Jira, None) => return reject("jira mode missing"),
        (LiveSource::Jira, Some(JiraMode::Board)) if board_id.is_none() => {
            return reject("board mode without a board id");
        }
        (LiveSource::Jira, Some(_)) | (_, None) => {}
        (_, Some(_)) => return reject("jira mode on a github run"),
    }
    if report.rows_at_start > 0 || report.kpi_tiles_at_start > 0 {
        return reject("dashboard not empty at start");
    }
    if report.fresh_ingests != 1 || report.other_ingests > 0 {
        return reject("not exactly one fresh ingest");
    }
    if report.partial {
        return reject("partial load");
    }
    if !report.target_matched {
        return reject("loaded target differs from the run");
    }
    if report.issues == 0 || report.kpi_tiles == 0 || report.canvases == 0 {
        return reject("dashboard not rendered");
    }
    let times = [report.started_at, report.settled_at, report.shown_at];
    if !times.iter().all(|t| t.is_finite())
        || !(report.started_at <= report.settled_at && report.settled_at < report.shown_at)
    {
        return reject("times not in order");
    }
    if report.load_ms as f64 != (report.shown_at - report.started_at).round() {
        return reject("load time differs from the interval");
    }
    Ok(report)
}

// The one stdout line a live run ends on, built only from the validated value.
#[cfg(debug_assertions)]
pub(super) fn live_line(verdict: &Result<LiveReport, String>) -> String {
    match verdict {
        Ok(report) => format!(
            "SMOKE-LIVE {}",
            serde_json::to_string(report).unwrap_or_default()
        ),
        Err(reason) => format!(
            "SMOKE-FAIL {}",
            serde_json::to_string(reason).unwrap_or_default()
        ),
    }
}

#[cfg(all(test, debug_assertions))]
mod tests;
