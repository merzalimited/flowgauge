use super::project::{
    project_ci_fetch_impl, project_fetch_impl, project_merged_fetch_impl, GithubProjectRead,
    ProjectItem,
};
use super::saved_sign_in::{restore_once, GithubPersistence};
use super::sign_in::{
    commit_if_current, device_begin_impl, device_wait_impl, session_status_impl, DeviceBegin,
    PollClock, Session,
};
use super::*;
use crate::jira_credentials::{CredentialIssue, CredentialStore};
use crate::test_support::{
    isolated_test_owner, json_response, ScriptedServer, TempDir, ThreadLogCapture,
};
use futures_util::future::BoxFuture;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;
use std::path::Path;
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime};

pub(super) const DEVICE_CODE: &str = "3584d83530557fdd1f46af8289938c8ef79f9dc5";
pub(super) const USER_CODE: &str = "WDJB-MJHT";
pub(super) const TOKEN: &str = "ghu_synthetic1";
pub(super) const LOGIN: &str = "octocat";
pub(super) const DEVICE: &str = "POST /login/device/code";
pub(super) const ACCESS: &str = "POST /login/oauth/access_token";
pub(super) const USER: &str = "GET /user";
// The refresh token the device sign-in issues, and the pair a refresh rotates to.
pub(super) const REFRESH: &str = "ghr_R1";
pub(super) const ROTATED_TOKEN: &str = "ghu_synthetic2";
pub(super) const ROTATED_REFRESH: &str = "ghr_R2";

pub(super) fn client() -> reqwest::Client {
    crate::http::http_client_builder().build().unwrap()
}

// The documented device-code answer, with a 1-second interval so a wire test polls quickly.
pub(super) fn device_body(interval: u64) -> Value {
    json!({
        "device_code": DEVICE_CODE,
        "user_code": USER_CODE,
        "verification_uri": "https://github.com/login/device",
        "expires_in": 900,
        "interval": interval
    })
}

pub(super) fn token_body() -> Value {
    granted(TOKEN, REFRESH)
}

// The documented token answer, for the device poll and the refresh alike.
pub(super) fn granted(token: &str, refresh: &str) -> Value {
    json!({
        "access_token": token,
        "expires_in": 28800,
        "refresh_token": refresh,
        "refresh_token_expires_in": 15897600,
        "token_type": "bearer",
        "scope": ""
    })
}

pub(super) fn user_body() -> Value {
    json!({ "login": LOGIN, "id": 1 })
}

pub(super) fn user_route() -> (String, String) {
    (USER.into(), json_response(200, &user_body()))
}

pub(super) async fn begin_against(
    server: &ScriptedServer,
    state: &GithubSession,
) -> Result<DeviceBegin, GithubFailure> {
    device_begin_impl(&client(), &server.base, state, |_| true).await
}

// A clock the wait steps itself: a sleep advances it by the requested duration and returns
// at once, so a polling schedule plays out exactly whatever the machine's load.
pub(super) struct SteppedClock(Mutex<Instant>);

impl SteppedClock {
    pub(super) fn new() -> Self {
        Self(Mutex::new(Instant::now()))
    }
}

impl PollClock for SteppedClock {
    fn now(&self) -> Instant {
        *lock_field(&self.0)
    }

    async fn sleep(&self, dur: Duration, _cancel: &AtomicBool) -> Result<(), GithubFailure> {
        *lock_field(&self.0) += dur;
        Ok(())
    }
}

// A secure store in memory. Each switch turns on one failure; every save is recorded as it
// arrives, before a hold or a failure applies.
#[derive(Default)]
pub(super) struct FakeStore {
    pub(super) item: Mutex<Option<Vec<u8>>>,
    pub(super) fail_load: AtomicBool,
    // A load that answers this issue for as long as a record is stored, as the native store does
    // for a record it rejects; once the record is gone, the load answers `None`.
    pub(super) reject_stored: Mutex<Option<CredentialIssue>>,
    pub(super) fail_save: AtomicBool,
    pub(super) fail_delete: AtomicBool,
    // A delete that reports success but leaves the item in place.
    pub(super) delete_keeps: AtomicBool,
    // A save that stores other bytes than it was given, so its readback differs.
    pub(super) readback_other: AtomicBool,
    held: Mutex<Option<mpsc::Receiver<()>>>,
    // Signalled each time a save is entered.
    pub(super) save_entered: tokio::sync::Notify,
    saves: Mutex<Vec<Vec<u8>>>,
    pub(super) deletes: AtomicUsize,
}

impl FakeStore {
    pub(super) fn holding(record: &str) -> Arc<Self> {
        let store = Self::default();
        *lock_field(&store.item) = Some(record.as_bytes().to_vec());
        Arc::new(store)
    }

    // The next save parks until the returned sender sends or is dropped.
    pub(super) fn hold_save(&self) -> mpsc::Sender<()> {
        let (release, held) = mpsc::channel();
        *lock_field(&self.held) = Some(held);
        release
    }

    pub(super) fn item_text(&self) -> Option<String> {
        lock_field(&self.item)
            .as_ref()
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
    }

    pub(super) fn save_texts(&self) -> Vec<String> {
        lock_field(&self.saves)
            .iter()
            .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
            .collect()
    }
}

impl CredentialStore for FakeStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        if self.fail_load.load(Ordering::SeqCst) {
            return Err(CredentialIssue::Unavailable);
        }
        let item = lock_field(&self.item).clone();
        match (*lock_field(&self.reject_stored), &item) {
            (Some(issue), Some(_)) => Err(issue),
            _ => Ok(item),
        }
    }

    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        lock_field(&self.saves).push(bytes.to_vec());
        // The hold is taken before the signal, so a test that arms the next hold once it sees
        // this save enter cannot hand that hold to this save.
        let held = lock_field(&self.held).take();
        self.save_entered.notify_one();
        if let Some(held) = held {
            let _ = held.recv();
        }
        if self.fail_save.load(Ordering::SeqCst) {
            return Err(CredentialIssue::Unavailable);
        }
        *lock_field(&self.item) = Some(if self.readback_other.load(Ordering::SeqCst) {
            record("ghr_other").into_bytes()
        } else {
            bytes.to_vec()
        });
        Ok(())
    }

    fn delete(&self) -> Result<(), CredentialIssue> {
        self.deletes.fetch_add(1, Ordering::SeqCst);
        if self.fail_delete.load(Ordering::SeqCst) {
            return Err(CredentialIssue::Unavailable);
        }
        if !self.delete_keeps.load(Ordering::SeqCst) {
            *lock_field(&self.item) = None;
        }
        Ok(())
    }
}

// The saved record that holds `refresh`, byte for byte as the store receives it.
pub(super) fn record(refresh: &str) -> String {
    format!(r#"{{"version":1,"refresh":"{refresh}"}}"#)
}

// The secure store, restore block and refresh endpoint of a desktop start, pointed at a fake
// store and a scripted server.
pub(super) fn persistence(
    store: &Arc<FakeStore>,
    block_path: &Path,
    refresh_base: &str,
) -> Arc<GithubPersistence> {
    Arc::new(GithubPersistence {
        store: store.clone(),
        block_path: block_path.to_path_buf(),
        gate: Mutex::new(()),
        refresh_base: refresh_base.into(),
        _owner: isolated_test_owner(),
    })
}

// A device sign-in against `server` that the store remembered.
pub(super) async fn remembered_session(
    server: &ScriptedServer,
    store: &Arc<FakeStore>,
    block_path: &Path,
) -> GithubSession {
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(store, block_path, &server.base));
    begin_against(server, &state).await.unwrap();
    let connected = device_wait_impl(
        &client(),
        &server.base,
        &server.base,
        &state,
        &SteppedClock::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        serde_json::to_value(connected).unwrap()["saved"],
        "remembered"
    );
    state
}

// A fresh process on the same store and block path: its first status read restores, with GitHub
// at `server_base`.
pub(super) async fn restart(
    store: &Arc<FakeStore>,
    block_path: &Path,
    server_base: &str,
) -> (GithubSession, Value) {
    let state = GithubSession::default();
    *lock_field(&state.persistence) = Some(persistence(store, block_path, server_base));
    restore_once(&client(), server_base, &state).await;
    let status = serde_json::to_value(session_status_impl(&state)).unwrap();
    (state, status)
}

// A server that answers the scripted responses IN ORDER, one per connection, recording each
// raw request before it answers. Order, not request line, because every Project read is the
// same `POST /graphql` and a route-by-request-line server cannot tell two of them apart.
// With a `hold` index it records that request's arrival and parks the answer until the test
// releases it, which is the window a cancel, a disconnect, a reconnect or a newer pull can
// land in.
pub(super) struct HeldServer {
    pub(super) base: String,
    pub(super) requests: std::sync::Arc<Mutex<Vec<String>>>,
    pub(super) received: std::sync::Arc<AtomicBool>,
    pub(super) release: std::sync::Arc<AtomicBool>,
}

impl HeldServer {
    pub(super) async fn wait_received(&self) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !self.received.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("held request did not arrive within 10 seconds");
    }
    pub(super) fn release(&self) {
        self.release.store(true, Ordering::SeqCst);
    }
    pub(super) fn raw_requests(&self) -> Vec<String> {
        lock_field(&self.requests).clone()
    }
}

pub(super) fn serve_in_order(responses: Vec<String>, hold: Option<usize>) -> HeldServer {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let requests = std::sync::Arc::new(Mutex::new(Vec::new()));
    let received = std::sync::Arc::new(AtomicBool::new(false));
    let release = std::sync::Arc::new(AtomicBool::new(false));
    let (recorder, got, go) = (
        std::sync::Arc::clone(&requests),
        std::sync::Arc::clone(&received),
        std::sync::Arc::clone(&release),
    );
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        for (i, response) in responses.into_iter().enumerate() {
            let (mut socket, _) = listener.accept().unwrap();
            let mut raw: Vec<u8> = Vec::new();
            let mut buf = [0_u8; 8192];
            // Read until the DECLARED body has arrived: a client may flush headers and body
            // separately, and a single read would record a request with no body.
            while let Ok(n) = socket.read(&mut buf) {
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&raw).into_owned();
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let declared = text[..head_end]
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
                        .and_then(|l| l.split(':').nth(1))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if raw.len() - (head_end + 4) >= declared {
                        break;
                    }
                }
            }
            lock_field(&recorder).push(String::from_utf8_lossy(&raw).into_owned());
            if hold == Some(i) {
                got.store(true, Ordering::SeqCst);
                while !go.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
            let _ = socket.write_all(response.as_bytes());
        }
    });
    HeldServer {
        base,
        requests,
        received,
        release,
    }
}

// One pull request's entry in the fixture's cross-reference batch, by id.
pub(super) fn batch_pull<'a>(body: &'a mut Value, id: &str) -> &'a mut Value {
    body["data"]["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == id)
        .unwrap_or_else(|| panic!("{id} is in the cross-reference batch"))
}

// One closing pull request as the page receives it, by id, wherever it closes an issue.
pub(super) fn review_mut<'a>(read: &'a mut Value, id: &str) -> &'a mut Value {
    read["items"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .filter_map(|i| {
            i.pointer_mut("/issue/closingPrs/reviews")
                .and_then(Value::as_array_mut)
        })
        .flatten()
        .find(|r| r["id"] == id)
        .unwrap_or_else(|| panic!("{id} closes an issue"))
}

pub(super) fn reverts_of(read: &StagedProjectRead, id: &str) -> Value {
    review_mut(&mut read.value.clone(), id)["reverts"].clone()
}

pub(super) fn queued_http_server(responses: Vec<String>) -> HeldServer {
    serve_in_order(responses, None)
}

pub(super) const PROJECT_REF: &str = "https://github.com/orgs/flowgauge-labs/projects/7";

// The order the load must ask in: identity, then each connection on its own cursor, then the
// issues' Status timelines by id, then the three nested connections that carried a second page,
// then the merged closing pull requests' cross-references and heads by id, then the App
// installations this sign-in can reach, then each merged closing pull request's CI evidence
// over REST, in item order.
pub(super) const ANSWER_ORDER: [&str; 24] = [
    "identity",
    "fieldsPage1",
    "fieldsPage2",
    "itemsPage1",
    "itemsPage2",
    "timelineBatch1",
    "itemFieldValuesPage2",
    "issueLabelsPage2",
    "issueTimelinePage2",
    "revertBatch1",
    "installations",
    "pr73Runs",
    "pr73MergedCheckRuns",
    "pr73Statuses",
    "pr81Runs",
    "pr81CheckRuns",
    "pr81Statuses",
    "pr82Runs",
    "pr82Commits",
    "pr82MergedCheckRuns",
    "pr82Statuses",
    "pr110Runs",
    "pr110CheckRuns",
    "pr110Statuses",
];

// Where the installations answer and PR_110's first REST answer sit in that order.
pub(super) const INSTALLATIONS_ANSWER: usize = 10;

pub(super) fn project_fixture() -> Value {
    let mut fixture: Value = serde_json::from_str(include_str!(
        "../../../fixtures/github-projects-current.json"
    ))
    .expect("fixtures/github-projects-current.json parses");
    // A non-single-select field with the same name keeps these tests on the seeded
    // fieldValues path, where their nested pages and refusals can still be exercised.
    fixture["responses"]["fieldsPage2"]["data"]["organization"]["projectV2"]["fields"]["nodes"]
        [0]["name"] = json!("status");
    fixture
}

// Every grant the CI evidence needs, beside ones it does not read.
pub(super) fn every_grant() -> Value {
    json!({
        "checks": "read",
        "actions": "read",
        "statuses": "read",
        "pull_requests": "read",
        "metadata": "read"
    })
}

// One page of `GET /user/installations` in GitHub's documented shape: each installation's
// account and the permissions it grants, beside fields the read drops.
pub(super) fn installations_body(accounts: &[(&str, Value)]) -> Value {
    let installations: Vec<Value> = accounts
        .iter()
        .enumerate()
        .map(|(i, (login, permissions))| {
            json!({
                "id": i + 1,
                "account": { "login": login, "id": i + 100, "type": "Organization" },
                "repository_selection": "all",
                "permissions": permissions
            })
        })
        .collect();
    json!({ "total_count": installations.len(), "installations": installations })
}

// The fixture's ten GraphQL answers, one installations page naming the Project's own
// organisation with every grant, and the fixture's thirteen REST answers, with `edit` free to
// change one of them: a failure test then differs from the complete read in exactly the thing
// it is about.
pub(super) fn project_answers(fixture: &Value, edit: impl Fn(&str, &mut Value)) -> Vec<String> {
    ANSWER_ORDER
        .iter()
        .map(|key| {
            let mut body = match *key {
                "installations" => installations_body(&[("flowgauge-labs", every_grant())]),
                _ => fixture["responses"][key].clone(),
            };
            edit(key, &mut body);
            json_response(200, &body)
        })
        .collect()
}

// The read the page receives from those answers: the fixture's expected read, revert and CI
// evidence included, with no account withholding a grant.
pub(super) fn expected_read(fixture: &Value) -> Value {
    fixture["expected"].clone()
}

// A scripted answer carrying one extra header, for the limit headers GitHub sends beside a 200.
pub(super) fn json_response_with_header(status: u16, header: &str, body: &Value) -> String {
    json_response(status, body).replacen("\r\n", &format!("\r\n{header}\r\n"), 1)
}

pub(super) fn connected_session() -> GithubSession {
    let state = GithubSession::default();
    lock_field(&state.cell).current = Some(Session {
        token: TOKEN.into(),
        login: LOGIN.into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: REFRESH.into(),
    });
    state
}

// A Project load as a test sees it, run as the page runs it: the core, then the merged stage,
// then the CI stage when the merged stage left CI owed. It holds the typed core, the value the
// page ends with, each stage's event line, and the ids each CI batch carried, in arrival order.
pub(super) struct StagedProjectRead {
    pub(super) core: GithubProjectRead,
    pub(super) value: Value,
    pub(super) core_detail: String,
    pub(super) merged_detail: String,
    pub(super) ci_detail: Option<String>,
    pub(super) settled: Vec<String>,
}

// A test view: typed items through the core, the page-shaped value through `Serialize`.
impl std::ops::Deref for StagedProjectRead {
    type Target = GithubProjectRead;
    fn deref(&self) -> &GithubProjectRead {
        &self.core
    }
}

impl Serialize for StagedProjectRead {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.value.serialize(serializer)
    }
}

// The event line one stage wrote. A refused read and a stage that never ran have none, and say
// so rather than hand an assertion an empty line.
fn staged_line(
    read: &Result<StagedProjectRead, GithubFailure>,
    stage: &str,
    line: impl Fn(&StagedProjectRead) -> Option<&String>,
) -> String {
    let read = read
        .as_ref()
        .unwrap_or_else(|e| panic!("the Project read refused, so no {stage} line: {e}"));
    line(read)
        .unwrap_or_else(|| panic!("the {stage} stage did not run"))
        .clone()
}

pub(super) fn staged_core_detail(read: &Result<StagedProjectRead, GithubFailure>) -> String {
    staged_line(read, "core", |read| Some(&read.core_detail))
}

pub(super) fn staged_merged_detail(read: &Result<StagedProjectRead, GithubFailure>) -> String {
    staged_line(read, "merged", |read| Some(&read.merged_detail))
}

pub(super) fn staged_ci_detail(read: &Result<StagedProjectRead, GithubFailure>) -> String {
    staged_line(read, "CI", |read| read.ci_detail.as_ref())
}

// Each closing pull request with this id, wherever it closes an issue. An id the core does not
// hold is a stage answering for another read, so it fails loudly.
fn reviews_with<'a>(value: &'a mut Value, id: &Value) -> Vec<&'a mut Value> {
    let reviews: Vec<&mut Value> = value["items"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .filter_map(|i| {
            i.pointer_mut("/issue/closingPrs/reviews")
                .and_then(Value::as_array_mut)
        })
        .flatten()
        .filter(|review| review["id"] == *id)
        .collect();
    assert!(!reviews.is_empty(), "{id} closes no issue in the core");
    reviews
}

// The value the page ends with, from the stage answers as they were serialised: the core, then
// each closing pull request's reverts and CI state from the merged answer with the permissions
// and the two revert counts the page derives from it, then each CI verdict and the budget reset
// from the CI answer.
pub(super) fn compose_staged_value(
    core: &GithubProjectRead,
    merged: &Value,
    ci: Option<&Value>,
) -> Value {
    let mut value = serde_json::to_value(core).unwrap();
    let updates = merged["updates"].as_array().unwrap();
    for update in updates {
        for review in reviews_with(&mut value, &update["id"]) {
            for key in ["reverts", "revertsCapped", "ci"] {
                review[key] = update[key].clone();
            }
        }
    }
    value["ciPermissions"] = merged["ciPermissions"].clone();
    value["unreadableRevertRefs"] =
        json!(updates.iter().filter(|u| u["reverts"].is_null()).count());
    value["revertRefsCapped"] = json!(updates
        .iter()
        .filter(|u| u["revertsCapped"] == true)
        .count());
    for update in ci.map_or(&[][..], |ci| ci["updates"].as_array().unwrap().as_slice()) {
        for review in reviews_with(&mut value, &update["id"]) {
            review["ci"] = update["ci"].clone();
        }
    }
    value["ciBudgetReset"] = ci.map_or(Value::Null, |ci| ci["ciBudgetReset"].clone());
    value
}

// The fixture's expected read as the core answers it: no permissions, budget reset or revert
// counts, and each closing pull request with the keys the core reads alone.
pub(super) fn expected_core_read(fixture: &Value) -> Value {
    let mut expected = expected_read(fixture);
    let read = expected.as_object_mut().unwrap();
    for key in [
        "ciPermissions",
        "ciBudgetReset",
        "unreadableRevertRefs",
        "revertRefsCapped",
    ] {
        read.remove(key)
            .unwrap_or_else(|| panic!("the expected read holds {key}"));
    }
    for item in expected["items"].as_array_mut().unwrap() {
        let reviews = item
            .pointer_mut("/issue/closingPrs/reviews")
            .and_then(Value::as_array_mut);
        for review in reviews.into_iter().flatten() {
            let review = review.as_object_mut().unwrap();
            for key in ["reverts", "revertsCapped", "ci"] {
                review.remove(key);
            }
        }
    }
    expected
}

// A sign-in installed over the current one, with no Disconnect between: the epoch moves on.
pub(super) fn sign_in_again(state: &GithubSession) {
    let mut cell = lock_field(&state.cell);
    let epoch = cell.epoch;
    let session = Session {
        token: TOKEN.into(),
        login: "hubot".into(),
        user_id: None,
        expires_at: SystemTime::now() + Duration::from_secs(3600),
        refresh: String::new(),
    };
    commit_if_current(&mut cell, epoch, session).unwrap();
}

// One Project load, plus the progress the card would have seen.
pub(super) async fn fetch_project(
    base: &str,
    state: &GithubSession,
) -> (
    Result<StagedProjectRead, GithubFailure>,
    Vec<(String, u64, u64)>,
) {
    fetch_project_with(base, state, None).await
}

// The same load, saving and reusing CI verdicts in the database at `ci_cache`.
pub(super) async fn fetch_project_with(
    base: &str,
    state: &GithubSession,
    ci_cache: Option<&std::path::Path>,
) -> (
    Result<StagedProjectRead, GithubFailure>,
    Vec<(String, u64, u64)>,
) {
    let seen = Mutex::new(Vec::new());
    let core = project_fetch_impl(&client(), base, state, PROJECT_REF, &|p| {
        lock_field(&seen).push((p.phase.to_string(), p.loaded, p.total));
    })
    .await;
    let progress = lock_field(&seen).clone();
    (
        finish_project_stages(base, state, ci_cache, core).await,
        progress,
    )
}

// The stages the page runs once the core answers, on the same server; the first stage that
// fails is the result, as the single read's failure was.
async fn finish_project_stages(
    base: &str,
    state: &GithubSession,
    ci_cache: Option<&Path>,
    core: Result<GithubProjectRead, GithubFailure>,
) -> Result<StagedProjectRead, GithubFailure> {
    let core_detail = project_detail(&core);
    let core = core?;
    let merged = project_merged_fetch_impl(&client(), base, state).await;
    let merged_detail = project_merged_detail(&merged);
    let merged = serde_json::to_value(merged?).unwrap();
    let owed = merged["updates"]
        .as_array()
        .unwrap()
        .iter()
        .any(|update| update["ci"] == ci_kind("notread"));
    let settled = Mutex::new(Vec::new());
    let (ci, ci_detail) = if owed {
        let ci = project_ci_fetch_impl(&client(), base, state, ci_cache, &|batch| {
            lock_field(&settled).extend(batch.into_iter().map(|update| update.id));
        })
        .await;
        let detail = project_ci_detail(&ci);
        (Some(serde_json::to_value(ci?).unwrap()), Some(detail))
    } else {
        (None, None)
    };
    let settled = lock_field(&settled).clone();
    Ok(StagedProjectRead {
        value: compose_staged_value(&core, &merged, ci.as_ref()),
        core,
        core_detail,
        merged_detail,
        ci_detail,
        settled,
    })
}

// The head-and-body split of a recorded request, so a test can assert what the query asked for.
pub(super) fn request_body(raw: &str) -> String {
    raw.split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .unwrap_or("")
        .into()
}

// One item on the fixture's second items page, by id, for an edit that concerns that card.
pub(super) fn page2_item<'a>(body: &'a mut Value, id: &str) -> &'a mut Value {
    body["data"]["organization"]["projectV2"]["items"]["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == id)
        .unwrap_or_else(|| panic!("{id} is on the second items page"))
}

// One issue's entry in the fixture's batched timeline read, by id.
pub(super) fn batch_issue<'a>(body: &'a mut Value, id: &str) -> &'a mut Value {
    body["data"]["nodes"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|n| n["id"] == id)
        .unwrap_or_else(|| panic!("{id} is in the timeline batch"))
}

pub(super) fn item<'a>(read: &'a GithubProjectRead, id: &str) -> &'a ProjectItem {
    read.items.iter().find(|i| i.id == id).unwrap()
}

pub(super) fn event_statuses(item: &ProjectItem) -> Vec<(&str, &str)> {
    item.issue
        .as_ref()
        .unwrap()
        .status_events
        .iter()
        .map(|e| (e.previous_status.as_str(), e.status.as_str()))
        .collect()
}

pub(super) async fn read_with(
    edit: impl Fn(&str, &mut Value),
) -> Result<StagedProjectRead, GithubFailure> {
    let server = queued_http_server(project_answers(&project_fixture(), edit));
    fetch_project(&server.base, &connected_session()).await.0
}

pub(super) fn request_line(raw: &str) -> &str {
    raw.lines().next().unwrap_or("")
}

pub(super) fn budget_exhausted(reset: &str) -> Value {
    json!({ "kind": "budgetexhausted", "reset": reset })
}

pub(super) fn check_runs_line(repo: &str, sha: &str, page: u32) -> String {
    format!("GET {repo}/commits/{sha}/check-runs?filter=all&per_page=100&page={page} HTTP/1.1")
}

// The CI cache payload for `login`, with no account withholding the Checks or the Commit statuses
// read.
pub(super) fn ci_cache_body(login: &str, actions_missing: &[&str], entries: Value) -> Value {
    json!({
        "version": 5,
        "fingerprint": {
            "login": login,
            "checks_missing": [],
            "actions_missing": actions_missing,
            "statuses_missing": []
        },
        "entries": entries
    })
}

pub(super) fn ci_cache_in(tmp: &TempDir) -> std::path::PathBuf {
    desktop_db_in(tmp)
}

pub(super) const CI_READ_MS: i64 = 1_788_220_800_000;
pub(super) const CI_OLD: &str = "2026-08-01T23:59:59Z";
pub(super) const CI_FUTURE: &str = "2026-09-01T00:00:01Z";

// Even a matching saved verdict must not settle an excluded pull request.
pub(super) fn ci_window_cache(tmp: &TempDir, old: &str, future: &str) -> std::path::PathBuf {
    let path = ci_cache_in(tmp);
    let mut entries = json!({});
    for (id, at) in [(old, CI_OLD), (future, CI_FUTURE)] {
        entries[id] = other_entry();
        entries[id]["merged_at"] = json!(at);
    }
    write_row(&path, "ci", &ci_cache_body(LOGIN, &[], entries));
    path
}

pub(super) fn ci_window_server(
    mut answers: Vec<String>,
    first_ci: usize,
    all_old: bool,
) -> HeldServer {
    answers.truncate(first_ci);
    if !all_old {
        for _ in 0..2 {
            answers.extend([ok(&runs(vec![])), no_check_runs(), no_statuses()]);
        }
    }
    queued_http_server(answers)
}

pub(super) fn ci_window_read_at() -> String {
    let at = github_instant_at(CI_READ_MS);
    assert_eq!(at, "2026-09-01T00:00:00Z");
    at
}

pub(super) fn ci_kind(kind: &str) -> Value {
    json!({ "kind": kind })
}

pub(super) fn ci_of(read: &StagedProjectRead, id: &str) -> Value {
    review_mut(&mut read.value.clone(), id)["ci"].clone()
}

pub(super) fn commits(shas: &[String]) -> Value {
    shas.iter().map(|sha| json!({ "sha": sha })).collect()
}

pub(super) fn counted(failed_heads: u32, green: bool) -> Value {
    json!({ "kind": "counted", "failedHeads": failed_heads, "green": green })
}

pub(super) fn installations_line() -> String {
    "GET /user/installations?per_page=100&page=1 HTTP/1.1".to_string()
}

// An answer whose Link header says GitHub has a further page.
pub(super) fn more(body: &Value) -> String {
    json_response_with_header(
        200,
        "Link: <https://api.github.com/elsewhere?page=9>; rel=\"next\"",
        body,
    )
}

pub(super) fn no_check_runs() -> String {
    ok(&check_runs(vec![]))
}

pub(super) fn no_statuses() -> String {
    ok(&statuses(vec![]))
}

pub(super) fn ok(body: &Value) -> String {
    json_response(200, body)
}

// An edit to PR_110's head in the batch answer.
pub(super) fn on_pr110(f: impl Fn(&mut Value) + 'static) -> AnswerEdit {
    Box::new(move |key, body| {
        if key == "revertBatch1" {
            f(batch_pull(body, "PR_110"));
        }
    })
}

// A pull request of another Project, settled under the same sign-in.
pub(super) fn other_entry() -> Value {
    json!({
        "merged_at": "2026-07-01T09:00:00Z",
        "ci": { "kind": "counted", "failed_heads": 2, "green": false }
    })
}

pub(super) fn pending_ids(state: &GithubSession) -> Option<Vec<String>> {
    lock_field(&state.ci_pending)
        .as_ref()
        .map(|pending| pending.prs.iter().map(|pr| pr.id.clone()).collect())
}

// A CI wait that records what GitHub named and ends at once, so a limit costs a test no time.
// It records when the future is first polled, so a wait that is called but never awaited leaves
// no record. Called from a closure, never held as an opaque value: that would pin the borrowed
// lifetimes of the read it waits for.
pub(super) fn record_wait<'w>(
    waits: &'w Mutex<Vec<Duration>>,
    wait: Duration,
) -> BoxFuture<'w, Result<(), GithubFailure>> {
    Box::pin(async move {
        lock_field(waits).push(wait);
        Ok(())
    })
}

// A CI wait for a read that meets no rate limit.
pub(super) fn no_limit_wait<'w>(_: Duration) -> BoxFuture<'w, Result<(), GithubFailure>> {
    panic!("this read meets no rate limit")
}

// A CI wait a test holds, so a two-lane read moves only when the test says. Each call is recorded
// and announced as it is made; its wait counts as active from its first poll to its end, and
// `peak` keeps the most active at once. The first call's wait ends only once `release` is called,
// even if that came first; every later one ends at once. It is the read's clock too: `now` stands
// still until `advance` moves it, and `clock_reads` waits until the read has asked it the time.
pub(super) struct HeldWait {
    calls: Mutex<Vec<Duration>>,
    announce: tokio::sync::mpsc::UnboundedSender<Duration>,
    released: tokio::sync::Notify,
    active: AtomicUsize,
    peak: AtomicUsize,
    start: Instant,
    offset: Mutex<Duration>,
    read: tokio::sync::Semaphore,
}

impl HeldWait {
    pub(super) fn new() -> (HeldWait, tokio::sync::mpsc::UnboundedReceiver<Duration>) {
        let (announce, announced) = tokio::sync::mpsc::unbounded_channel();
        let held = HeldWait {
            calls: Mutex::new(Vec::new()),
            announce,
            released: tokio::sync::Notify::new(),
            active: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
            start: Instant::now(),
            offset: Mutex::new(Duration::ZERO),
            read: tokio::sync::Semaphore::new(0),
        };
        (held, announced)
    }

    pub(super) fn wait(&self, wait: Duration) -> BoxFuture<'_, Result<(), GithubFailure>> {
        let first = {
            let mut calls = lock_field(&self.calls);
            calls.push(wait);
            calls.len() == 1
        };
        // The test may have stopped listening; the call is recorded either way.
        let _ = self.announce.send(wait);
        Box::pin(async move {
            let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.peak.fetch_max(active, Ordering::SeqCst);
            if first {
                self.released.notified().await;
            }
            self.active.fetch_sub(1, Ordering::SeqCst);
            Ok(())
        })
    }

    pub(super) fn release(&self) {
        self.released.notify_one();
    }

    pub(super) fn now(&self) -> Instant {
        self.read.add_permits(1);
        self.start + *lock_field(&self.offset)
    }

    pub(super) fn advance(&self, by: Duration) {
        *lock_field(&self.offset) += by;
    }

    pub(super) async fn clock_reads(&self, reads: u32) {
        self.read
            .acquire_many(reads)
            .await
            .expect("the semaphore is never closed")
            .forget();
    }

    pub(super) fn calls(&self) -> Vec<Duration> {
        lock_field(&self.calls).clone()
    }

    pub(super) fn peak(&self) -> usize {
        self.peak.load(Ordering::SeqCst)
    }
}

pub(super) fn rate_limited(reset_s: u64) -> String {
    json_response_with_header(
        403,
        &format!("x-ratelimit-remaining: 0\r\nx-ratelimit-reset: {reset_s}"),
        &json!({ "message": "API rate limit exceeded" }),
    )
}

// The payload saved under `name`, parsed.
pub(super) fn read_row(path: &Path, name: &str) -> Value {
    serde_json::from_slice(&cache_row(path, name).expect("the cache has a row")).unwrap()
}

// The read with PR_110's REST answers replaced by `rest`, and the requests PR_110 made.
pub(super) async fn read_pr110(
    edit: &AnswerEdit,
    rest: Vec<String>,
) -> (Result<StagedProjectRead, GithubFailure>, Vec<String>) {
    let mut answers = project_answers(&project_fixture(), |k, b| edit(k, b));
    answers.truncate(PR110_ANSWER);
    answers.extend(rest);
    let server = queued_http_server(answers);
    let (read, _) = fetch_project(&server.base, &connected_session()).await;
    let requests = server
        .raw_requests()
        .iter()
        .skip(PR110_ANSWER)
        .map(|r| request_line(r).to_string())
        .collect();
    (read, requests)
}

// The read that leaves PR_81, PR_82 and PR_110 owed.
pub(super) async fn read_until_exhausted(
    state: &GithubSession,
    ci_cache: Option<&Path>,
) -> StagedProjectRead {
    let mut answers = project_answers(&project_fixture(), |_, _| {});
    answers.truncate(PR81_ANSWER);
    answers.push(rate_limited(RESET_S));
    let server = queued_http_server(answers);
    fetch_project_with(&server.base, state, ci_cache)
        .await
        .0
        .expect("a spent REST budget never refuses the Project read")
}

pub(super) fn request_lines(server: &HeldServer) -> Vec<String> {
    server
        .raw_requests()
        .iter()
        .map(|r| request_line(r).to_string())
        .collect()
}

pub(super) fn rest_ci_reads(server: &HeldServer) -> usize {
    server
        .raw_requests()
        .iter()
        .filter(|r| r.starts_with("GET /repos/"))
        .count()
}

// The installations page, then the fixture's CI answers from `from` in ANSWER_ORDER on.
pub(super) fn retry_answers(fixture: &Value, from: usize) -> Vec<String> {
    let answers = project_answers(fixture, |_, _| {});
    let mut retry = vec![answers[INSTALLATIONS_ANSWER].clone()];
    retry.extend_from_slice(&answers[from..]);
    retry
}

// One retry, plus the progress the card would have seen.
pub(super) async fn retry_with(
    base: &str,
    state: &GithubSession,
    ci_cache: Option<&Path>,
) -> (
    Result<GithubCiRetry, GithubFailure>,
    Vec<(String, u64, u64)>,
) {
    let seen = Mutex::new(Vec::new());
    let r = ci_retry_impl(&client(), base, state, ci_cache, &|p| {
        lock_field(&seen).push((p.phase.to_string(), p.loaded, p.total));
    })
    .await;
    let progress = lock_field(&seen).clone();
    (r, progress)
}

pub(super) fn runs(list: Vec<Value>) -> Value {
    json!({ "total_count": list.len(), "workflow_runs": list })
}

pub(super) fn runs_line(created_by_merge: bool, page: u32) -> String {
    let created = if created_by_merge {
        "&created=*..2026-08-17T10%3A30%3A00Z"
    } else {
        ""
    };
    format!(
        "GET {REPO}/actions/runs?branch=feature%2Frename-column{created}\
             &per_page=100&page={page} HTTP/1.1"
    )
}

pub(super) fn statuses_line(repo: &str, sha: &str, page: u32) -> String {
    format!("GET {repo}/commits/{sha}/statuses?per_page=100&page={page} HTTP/1.1")
}

pub(super) fn with_entry(mut entries: Value, id: &str, entry: Value) -> Value {
    entries[id] = entry;
    entries
}

pub(super) fn write_row(path: &Path, name: &str, body: &Value) {
    seed_cache_rows(path, &[(name, &serde_json::to_vec(body).unwrap())]);
}

pub(super) const OID_110: &str = "110a000000000000000000000000000000000001";

// Where PR_81's and PR_82's first REST answers sit in ANSWER_ORDER.
pub(super) const PR81_ANSWER: usize = 14;

pub(super) const REPO: &str = "/repos/flowgauge-labs/flow-metrics-dashboard";

pub(super) const RESET: &str = "2025-09-16T06:20:00Z";

// 2025-09-16T06:20:00Z, by `date -u -r 1758003600`, and an hour after it.
pub(super) const RESET_S: u64 = 1_758_003_600;

pub(super) const PR110_ANSWER: usize = 21;

// What one failure case changes about one of the answers: the key says which.
pub(super) type AnswerEdit = Box<dyn Fn(&str, &mut Value)>;

// One closing pull request's CI evidence as the fixture's expected read carries it.
pub(super) fn expected_ci(fixture: &Value, id: &str) -> Value {
    fixture["expected"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item.pointer("/issue/closingPrs/reviews")?.as_array())
        .flatten()
        .find(|review| review["id"] == id)
        .unwrap_or_else(|| panic!("the expected read names {id}"))["ci"]
        .clone()
}

// The expected read with no CI evidence on any closing pull request.
pub(super) fn without_ci(expected: &mut Value) {
    for item in expected["items"].as_array_mut().unwrap() {
        let reviews = item
            .pointer_mut("/issue/closingPrs/reviews")
            .and_then(Value::as_array_mut);
        for review in reviews.into_iter().flatten() {
            review["ci"] = Value::Null;
        }
    }
}

pub(super) fn read_field<'a>(line: &'a str, key: &str) -> &'a str {
    line.split_whitespace()
        .find_map(|part| part.strip_prefix(key)?.strip_prefix('='))
        .unwrap_or_else(|| panic!("no {key}= in: {line}"))
}

pub(super) fn read_count(line: &str, key: &str) -> usize {
    read_field(line, key)
        .parse()
        .unwrap_or_else(|_| panic!("{key}= is not a count in: {line}"))
}

pub(super) const READ_LINE_KEYS: [&str; 8] = [
    "op",
    "outcome",
    "elapsed_ms",
    "requests",
    "ci_requests",
    "ci_ms",
    "limit_waits",
    "limit_wait_ms",
];

pub(super) fn read_keys(line: &str) -> Vec<&str> {
    line.split_whitespace()
        .filter_map(|part| part.split_once('='))
        .map(|(key, _)| key)
        .collect()
}

// A log line holds a figure only as whole space-separated tokens, so "items=20" is not met by
// "items=200". `tokens` is one token or a run of adjacent ones.
pub(super) fn has_tokens(line: &str, tokens: &str) -> bool {
    let want: Vec<&str> = tokens.split_whitespace().collect();
    let have: Vec<&str> = line.split_whitespace().collect();
    have.windows(want.len()).any(|run| run == want)
}

pub(super) fn check_runs(list: Vec<Value>) -> Value {
    json!({ "total_count": list.len(), "check_runs": list })
}

pub(super) fn statuses(list: Vec<Value>) -> Value {
    Value::Array(list)
}

pub(super) fn usage_pull_request_fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../fixtures/github-usage-pull-requests.json"
    ))
    .unwrap()
}

pub(super) fn usage_pull_request_answers(fixture: &Value) -> Vec<String> {
    let mut answers = vec![
        json_response(200, &fixture["inventory"]),
        json_response(200, &fixture["metadata"]),
        json_response(200, &fixture["probe"]),
    ];
    answers.extend(
        fixture["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|page| json_response(200, page)),
    );
    answers
}

pub(super) fn engineering_flow_fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../fixtures/github-engineering-flow.json"
    ))
    .unwrap()
}

// The aggregate budget's preflight, then the selected installation's inventory, then the pages.
pub(super) fn engineering_flow_answers(fixture: &Value, pages: &[&Value]) -> Vec<String> {
    let mut members = vec![json_response(200, &fixture["inventory"])];
    members.extend(pages.iter().map(|page| json_response(200, page)));
    engineering_flow_wire(members)
}

pub(super) fn engineering_flow_wire(members: Vec<String>) -> Vec<String> {
    let mut answers = vec![aggregate_rate_answer(500, 500)];
    answers.extend(with_aggregate_budget(members));
    answers
}

pub(super) fn engineering_flow_refs() -> [GithubRepositoryRef; 1] {
    [GithubRepositoryRef {
        installation_id: 101,
        repository_id: "R_REPOSITORY".into(),
    }]
}

pub(super) fn aggregate_rate_answer(core: u64, graphql: u64) -> String {
    json_response_with_header(200, &format!("x-ratelimit-resource: core\r\nx-ratelimit-remaining: {core}\r\nx-ratelimit-reset: {RESET_S}"),
        &json!({"resources":{"core":{"remaining":core,"reset":RESET_S},"graphql":{"remaining":graphql,"reset":RESET_S}}}))
}

pub(super) fn with_aggregate_budget(answers: Vec<String>) -> Vec<String> {
    answers.into_iter().map(|answer| {
        let resource = if answer.contains("\"data\"") || answer.contains("\"errors\"") {"graphql"} else {"core"};
        answer.replacen("\r\n", &format!("\r\nx-ratelimit-resource: {resource}\r\nx-ratelimit-remaining: 500\r\nx-ratelimit-reset: {RESET_S}\r\n"), 1)
    }).collect()
}

pub(super) fn repository_fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../fixtures/github-repository-current.json"
    ))
    .unwrap()
}

pub(super) fn repository_inventory_answers(fixture: &Value) -> Vec<String> {
    let next = "Link: <https://evil.invalid/steal>; rel=\"next\"";
    let mut answers = Vec::new();
    for page in fixture["installationPages"].as_array().unwrap() {
        answers.push(if page["installations"][0]["id"] == 101 {
            json_response_with_header(200, next, page)
        } else {
            json_response(200, page)
        });
    }
    for installation in ["101", "202"] {
        let pages = fixture["repositoryPages"][installation].as_array().unwrap();
        for (index, page) in pages.iter().enumerate() {
            answers.push(if index + 1 < pages.len() {
                json_response_with_header(200, next, page)
            } else {
                json_response(200, page)
            });
        }
    }
    answers
}

pub(super) fn selected_repository_answers(fixture: &Value) -> Vec<String> {
    let pages = fixture["repositoryPages"]["101"].as_array().unwrap();
    pages
        .iter()
        .enumerate()
        .map(|(index, page)| {
            if index + 1 < pages.len() {
                json_response_with_header(
                    200,
                    "Link: <https://evil.invalid/steal>; rel=\"next\"",
                    page,
                )
            } else {
                json_response(200, page)
            }
        })
        .collect()
}

// Stage one reads the permission list after the issues and before the merged read's summary
// pages and detail batch.
pub(super) fn repository_issue_answers(fixture: &Value) -> Vec<String> {
    let mut answers = selected_repository_answers(fixture);
    for key in ["issues1", "issues2", "labels2"] {
        answers.push(json_response(200, &fixture["graphql"][key]));
    }
    answers.push(json_response(
        200,
        &installations_body(&[("octo-team", every_grant())]),
    ));
    for key in ["merged1", "merged2", "linkedPulls"] {
        answers.push(json_response(200, &fixture["graphql"][key]));
    }
    // Newest merge first: #502 merged after #501.
    for key in [
        "pr502Runs",
        "pr502Checks",
        "pr502Statuses",
        "pr501Runs",
        "pr501Checks",
        "pr501Statuses",
    ] {
        answers.push(json_response(200, &fixture["rest"][key]));
    }
    answers
}

// The request PR_502's workflow runs are read by, as a route prefix.
pub(super) const PR502_RUNS: &str =
    "GET /repos/octo-team/flow/actions/runs?branch=fix%2Fempty-board";

// The fixture's answer to PR_502's workflow runs.
pub(super) fn pr502_runs_answer() -> String {
    json_response(200, &repository_fixture()["rest"]["pr502Runs"])
}

// The six CI answers of the repository fixture, each keyed by the request it answers, for
// `scripted_http_server_in_turn`: the read's requests are not in a fixed order, so a test can make
// one request answer differently the second time it is sent.
pub(super) fn repository_ci_routes() -> Vec<(String, Vec<String>)> {
    let fixture = repository_fixture();
    let repo = "GET /repos/octo-team/flow";
    let (sha_502, sha_501) = (
        "5020000000000000000000000000000000000002",
        "5010000000000000000000000000000000000002",
    );
    [
        (PR502_RUNS.to_string(), "pr502Runs"),
        (
            format!("{repo}/commits/{sha_502}/check-runs"),
            "pr502Checks",
        ),
        (
            format!("{repo}/commits/{sha_502}/statuses"),
            "pr502Statuses",
        ),
        (
            format!("{repo}/actions/runs?branch=feature%2Fexport-csv"),
            "pr501Runs",
        ),
        (
            format!("{repo}/commits/{sha_501}/check-runs"),
            "pr501Checks",
        ),
        (
            format!("{repo}/commits/{sha_501}/statuses"),
            "pr501Statuses",
        ),
    ]
    .map(|(route, key)| (route, vec![json_response(200, &fixture["rest"][key])]))
    .into()
}

// The CI routes with PR_502's workflow runs answering `answers` in turn.
pub(super) fn repository_ci_routes_answering_runs_502(
    answers: Vec<String>,
) -> Vec<(String, Vec<String>)> {
    let mut routes = repository_ci_routes();
    routes
        .iter_mut()
        .find(|(route, _)| route == PR502_RUNS)
        .expect("PR_502's runs have a route")
        .1 = answers;
    routes
}

pub(super) fn read_members(dto: &mut Value) -> Vec<&mut Value> {
    if dto.get("reads").is_some() {
        dto["reads"].as_array_mut().unwrap().iter_mut().collect()
    } else {
        vec![dto]
    }
}

pub(super) fn member_reviews(member: &mut Value) -> impl Iterator<Item = &mut Value> {
    member["issues"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .filter_map(|issue| {
            issue
                .get_mut("closingPrs")?
                .get_mut("reviews")?
                .as_array_mut()
        })
        .flatten()
}

// The merged read the page starts once stage one answers, folded into stage one's JSON as the
// page folds it: each member's summary and reset, the combined limits, and every closing pull
// request's reverts and CI evidence.
pub(super) async fn finish_repository_merged(
    client: &reqwest::Client,
    base: &str,
    state: &GithubSession,
    mut dto: Value,
) -> Result<Value, GithubFailure> {
    let answer =
        serde_json::to_value(repository_merged_fetch_impl(client, base, state).await?).unwrap();
    let updates: std::collections::BTreeMap<String, &Value> = answer["updates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|update| (update["id"].as_str().unwrap().into(), update))
        .collect();
    assert_eq!(answer["updates"].as_array().unwrap().len(), updates.len());
    let mut applied = std::collections::BTreeSet::new();
    let repositories = answer["repositories"].as_array().unwrap();
    for member in read_members(&mut dto) {
        assert_eq!(member["mergedPullRequests"], json!({"kind":"notread"}));
        let summary = repositories
            .iter()
            .find(|summary| summary["repositoryId"] == member["repository"]["id"])
            .unwrap();
        member["mergedPullRequests"] = summary["mergedPullRequests"].clone();
        member["ciBudgetReset"] = summary["ciBudgetReset"].clone();
        for review in member_reviews(member) {
            let id = review["id"].as_str().unwrap().to_string();
            for key in ["reverts", "revertsCapped", "ci"] {
                review[key] = updates[&id][key].clone();
            }
            applied.insert(id);
        }
    }
    assert!(applied.iter().eq(updates.keys()));
    replace_quality_limits(&mut dto, &answer);
    Ok(dto)
}

// A later stage's limits replace what the stage before it reported; a single repository read
// has no combined budget to report.
pub(super) fn replace_quality_limits(dto: &mut Value, answer: &Value) {
    let limits = answer["qualityLimits"].as_array().unwrap();
    if dto.get("reads").is_some() {
        let read = dto.as_object_mut().unwrap();
        read.remove("qualityLimits");
        if !limits.is_empty() {
            read.insert("qualityLimits".into(), answer["qualityLimits"].clone());
        }
    } else {
        assert!(limits.is_empty());
    }
}

// A load up to its CI read, which stays owed for the test to judge or start itself.
pub(super) async fn repository_read_and_merged(
    client: &reqwest::Client,
    base: &str,
    state: &GithubSession,
    installation_id: u64,
    repository_id: &str,
    on_progress: &(dyn Fn(GithubProjectProgress) + Sync),
) -> Result<Value, GithubFailure> {
    let read = repository_fetch_impl(
        client,
        base,
        state,
        installation_id,
        repository_id,
        on_progress,
    )
    .await?;
    finish_repository_merged(client, base, state, serde_json::to_value(read).unwrap()).await
}

pub(super) fn aggregate_refs() -> Vec<GithubRepositoryRef> {
    vec![
        GithubRepositoryRef {
            installation_id: 101,
            repository_id: "R_A".into(),
        },
        GithubRepositoryRef {
            installation_id: 202,
            repository_id: "R_B".into(),
        },
    ]
}

pub(super) fn aggregate_member_answers(id: &str, name: &str, empty: bool) -> Vec<String> {
    let issue = json!({
        "id":format!("I_{id}"),"number":1,"title":"Filed issue",
        "createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-06T00:00:00Z",
        "closedAt":"2026-01-06T00:00:00Z","state":"CLOSED","stateReason":"COMPLETED",
        "repository":{"id":id,"nameWithOwner":name},"issueType":null,
        "subIssuesSummary":{"total":0},
        "labels":{"totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}},
        "closedByPullRequestsReferences":{"totalCount":0,"nodes":[]}
    });
    vec![
        json_response_with_header(
            200,
            "Link: <https://evil.invalid/steal>; rel=\"next\"",
            &json!({"total_count":2,"repositories":[{"node_id":"R_OTHER","full_name":"octo-team/other","private":false,"archived":false,"has_issues":false}]}),
        ),
        json_response(
            200,
            &json!({"total_count":2,"repositories":[{
                "node_id":id,"full_name":name,"private":true,"archived":false,"has_issues":true,
                "description":"SENTINEL-BODY","url":"https://evil.invalid/steal"
            }]}),
        ),
        json_response(
            200,
            &json!({"data":{"node":{"id":id,"nameWithOwner":name,"issues":{
                "totalCount":if empty {0} else {1},"nodes":if empty {vec![]} else {vec![issue]},
                "pageInfo":{"hasNextPage":false,"endCursor":null}
            }}}}),
        ),
        json_response(
            200,
            &json!({"data":{"node":{"id":id,"nameWithOwner":name,"pullRequests":{
                "totalCount":0,"nodes":[],"pageInfo":{"hasNextPage":false,"endCursor":null}
            }}}}),
        ),
        json_response(200, &installations_body(&[("octo-team", every_grant())])),
    ]
}

pub(super) fn aggregate_answers(empty: bool) -> Vec<String> {
    let a = aggregate_member_answers("R_A", "octo-team/a", false);
    let b = aggregate_member_answers("R_B", "octo-team/b", empty);
    let mut answers = vec![aggregate_rate_answer(500, 500)];
    answers.extend(with_aggregate_budget(vec![
        a[0].clone(),
        a[1].clone(),
        b[0].clone(),
        b[1].clone(),
        a[2].clone(),
        b[2].clone(),
        a[4].clone(),
        a[3].clone(),
        b[3].clone(),
    ]));
    answers
}

// The published database name, not the constant the code uses.
pub(super) fn desktop_db_in(tmp: &TempDir) -> std::path::PathBuf {
    tmp.0.join("desktop.sqlite3")
}

// The published schema of the cache table, written out here so a change to the code's own copy fails.
pub(super) const GITHUB_CACHE_SCHEMA: &str = "CREATE TABLE github_cache(
  name TEXT PRIMARY KEY CHECK (name IN ('ci', 'usage_list')),
  payload BLOB NOT NULL
) STRICT;";

// Writes these rows, each a name and its payload bytes, into the version 1 database at `path`,
// which is created when the file does not exist yet.
pub(super) fn seed_cache_rows(path: &Path, rows: &[(&str, &[u8])]) {
    let new = !path.exists();
    let mut conn = Connection::open(path).unwrap();
    let tx = conn.transaction().unwrap();
    if new {
        tx.execute_batch(GITHUB_CACHE_SCHEMA).unwrap();
        tx.pragma_update(None, "user_version", 1).unwrap();
    }
    for (name, payload) in rows {
        tx.execute(
            "INSERT OR REPLACE INTO github_cache(name, payload) VALUES (?1, ?2)",
            params![name, payload],
        )
        .unwrap();
    }
    tx.commit().unwrap();
}

// The payload saved under `name`, None when the table holds no such row.
pub(super) fn cache_row(path: &Path, name: &str) -> Option<Vec<u8>> {
    assert!(path.exists(), "no database at {}", path.display());
    assert!(
        std::fs::read(path)
            .unwrap()
            .starts_with(b"SQLite format 3\0"),
        "{} is not a SQLite database",
        path.display()
    );
    Connection::open(path)
        .unwrap()
        .query_row(
            "SELECT payload FROM github_cache WHERE name = ?1",
            [name],
            |row| row.get(0),
        )
        .optional()
        .unwrap()
}

// When a seeded list, or a save a test makes, last read every pull request.
pub(super) const SAVED_FULL_READ_MS: u64 = 1_000_000_000_000;

// The fixture's three pull requests, in the shape the page receives and the payload keeps.
pub(super) fn usage_list_pull_requests() -> Value {
    json!([
        {"id":"PR_OPEN","number":42,"title":"Open <work>","state":"OPEN","isDraft":true,"createdAt":"2026-09-01T10:00:00Z","closedAt":null,"mergedAt":null,"headRefName":"job/6","headRepository":{"id":"R_USAGE","nameWithOwner":"octocat/usage-demo"}},
        {"id":"PR_CLOSED","number":43,"title":"Closed work","state":"CLOSED","isDraft":false,"createdAt":"2026-09-02T10:00:00Z","closedAt":"2026-09-03T10:00:00Z","mergedAt":null,"headRefName":"deleted-branch","headRepository":null},
        {"id":"PR_MERGED","number":44,"title":"Fork work","state":"MERGED","isDraft":false,"createdAt":"2026-09-04T10:00:00Z","closedAt":"2026-09-05T10:00:00Z","mergedAt":"2026-09-05T10:00:00Z","headRefName":"feature","headRepository":{"id":"R_FORK","nameWithOwner":"fork-owner/usage-demo"}}
    ])
}

// octocat/usage-demo as the payload keeps it.
pub(super) fn usage_list_entry() -> Value {
    json!({
        "installation_id": 101,
        "name_with_owner": "octocat/usage-demo",
        "is_private": false,
        "is_archived": false,
        "has_issues": false,
        "default_branch": "develop",
        "read_at": "2026-09-13T09:00:00Z",
        "high_water": null,
        "full_read_ms": SAVED_FULL_READ_MS,
        "pull_requests": usage_list_pull_requests()
    })
}

pub(super) fn usage_list_body(login: &str, repositories: Value) -> Value {
    json!({ "version": 1, "login": login, "repositories": repositories })
}

// The desktop app with no saved sign-in, its app data folder at `data_dir`: it manages the
// GithubSession and answers the saved list lookup and Disconnect.
pub(super) fn github_app_in(data_dir: &Path) -> tauri::App<tauri::test::MockRuntime> {
    let mut context = tauri::test::mock_context(tauri::test::noop_assets());
    context.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(data_dir.to_path_buf()),
    );
    tauri::test::mock_builder()
        .manage(GithubSession::default())
        .invoke_handler(tauri::generate_handler![
            crate::github::github_usage_saved_pull_requests,
            crate::github::github_disconnect
        ])
        .build(context)
        .expect("the test app builds")
}

// The `github read:` lines a capture holds, arrival order.
pub(super) fn github_read_lines(capture: &ThreadLogCapture) -> Vec<String> {
    capture
        .lines()
        .into_iter()
        .filter(|l| l.starts_with("github read:"))
        .collect()
}

/// The Project items whose issue or pull request the app cannot read. GitHub hands such an item
/// back as type `REDACTED`, or with its content missing, and reports no error for it, so the
/// probe names them instead of passing on the items it can see. A draft issue has no issue or
/// pull request behind it and is not one.
pub(super) fn unreadable_project_items(items: &[Value]) -> Vec<String> {
    items
        .iter()
        .filter(|i| {
            i["type"] == json!("REDACTED")
                || (matches!(i["type"].as_str(), Some("ISSUE" | "PULL_REQUEST"))
                    && !i["content"]["number"].is_number())
        })
        .map(|i| {
            format!(
                "{} ({})",
                i["id"].as_str().unwrap_or("?"),
                i["type"].as_str().unwrap_or("?")
            )
        })
        .collect()
}
