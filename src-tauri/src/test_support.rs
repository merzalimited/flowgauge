use crate::desktop_instance::{acquire_owner, InstanceOwner};
use crate::sync::lock_field;
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

struct CapturingLogger;

static CAPTURING_LOGGER: CapturingLogger = CapturingLogger;
static CAPTURING_LOGGER_INIT: Once = Once::new();
static PROCESS_LOG_LINES: std::sync::OnceLock<Mutex<Option<Vec<String>>>> =
    std::sync::OnceLock::new();

impl log::Log for CapturingLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Info
    }

    fn log(&self, record: &log::Record<'_>) {
        if self.enabled(record.metadata()) {
            let line = record.args().to_string();
            if let Some(slot) = PROCESS_LOG_LINES.get() {
                if let Some(lines) = lock_field(slot).as_mut() {
                    lines.push(line.clone());
                }
            }
            // try_with: a line logged while this thread's locals are being torn down is dropped
            // from the thread capture rather than panicking inside the logger.
            let _ = THREAD_LOG_LINES.try_with(|cell| {
                if let Some(lines) = cell.borrow_mut().as_mut() {
                    lines.push(line);
                }
            });
        }
    }

    fn flush(&self) {}
}

// Installs the process-wide capturing logger once: cargo runs tests in parallel in one process,
// so the logger is shared, but every line it captures lands only in the ThreadLogCapture open on
// the thread that logged it. A test reads its own lines through that guard.
fn install_capturing_logger() {
    CAPTURING_LOGGER_INIT.call_once(|| {
        log::set_logger(&CAPTURING_LOGGER).expect("test logger should initialize once");
        log::set_max_level(log::LevelFilter::Info);
    });
}

pub(crate) struct ProcessLogCapture;

impl ProcessLogCapture {
    pub(crate) fn start() -> Self {
        install_capturing_logger();
        let slot = PROCESS_LOG_LINES.get_or_init(|| Mutex::new(None));
        let mut lines = lock_field(slot);
        assert!(lines.is_none(), "process log capture already open");
        *lines = Some(Vec::new());
        Self
    }

    pub(crate) fn lines(&self) -> Vec<String> {
        lock_field(PROCESS_LOG_LINES.get().unwrap())
            .clone()
            .expect("process log capture closed")
    }
}

impl Drop for ProcessLogCapture {
    fn drop(&mut self) {
        *lock_field(PROCESS_LOG_LINES.get().unwrap()) = None;
    }
}

// A capture scoped to the thread that opened it: the one observer for both a line's PRESENCE
// and its ABSENCE, unclouded by whatever a parallel test logs. The default #[tokio::test]
// runtime is current-thread, so everything one pull logs, reqwest's connection tasks included,
// lands on the test's own thread; the loopback server's thread logs nothing. The capture ends
// when the guard drops. Named in docs/TESTING-STRATEGY.md, section 2.
thread_local! {
    static THREAD_LOG_LINES: std::cell::RefCell<Option<Vec<String>>> = const { std::cell::RefCell::new(None) };
}

// The raw-pointer marker makes the guard neither Send nor Sync, so it cannot leave the thread
// whose capture it owns: moved elsewhere, its drop would clear that thread's capture and leave
// the opening thread's slot occupied for good.
pub(crate) struct ThreadLogCapture {
    _thread_bound: std::marker::PhantomData<*const ()>,
}

impl ThreadLogCapture {
    pub(crate) fn start() -> Self {
        install_capturing_logger();
        THREAD_LOG_LINES.with(|cell| {
            let mut slot = cell.borrow_mut();
            // A second guard on the same thread would replace the first one's lines, so the
            // outer guard would read a real but truncated list and an absence assertion could
            // pass on it. Refuse the nesting at the point it happens.
            assert!(
                slot.is_none(),
                "a ThreadLogCapture is already open on this thread"
            );
            *slot = Some(Vec::new());
        });
        ThreadLogCapture {
            _thread_bound: std::marker::PhantomData,
        }
    }

    // Every line this thread logged since start, arrival order. The slot is Some for the
    // guard's whole life (opened by start on this thread, cleared only by drop), so the
    // expect names a broken invariant rather than a reachable path; it never reads empty.
    pub(crate) fn lines(&self) -> Vec<String> {
        THREAD_LOG_LINES.with(|cell| {
            cell.borrow()
                .clone()
                .expect("ThreadLogCapture read on a thread that did not open it")
        })
    }
}

impl Drop for ThreadLogCapture {
    fn drop(&mut self) {
        THREAD_LOG_LINES.with(|cell| *cell.borrow_mut() = None);
    }
}

// A scripted loopback server, so a test can assert what went ON THE WIRE (verb, target, body)
// and not just what came back. It answers by REQUEST LINE, serves any number of connections,
// and RECORDS each raw request before writing its response — so once an awaited production
// call has returned, every request it made is already recorded and a test reads them with no
// wait. A request no route matches is recorded too and answered 404, so a request the fixture
// did not script shows up as an extra line instead of being silently swallowed.
// A local port probe is ignored unrecorded: a connection whose request line is not HTTP (a TLS
// ClientHello) is dropped at once, and a bare `GET /` is answered 404, which hides nothing
// because every production URL appends a non-empty path to the origin.
// Recurring cost: one ephemeral loopback port and one thread per test that builds one; holding a
// request adds no thread or port; a test whose fixture pages twice also pays a 250 ms PACE gap.
// Retire it when the live pull gains an injected transport seam, or when the desktop pull is
// removed.
pub(crate) struct ScriptedServer {
    pub(crate) base: String, // http://127.0.0.1:{port}
    pub(crate) requests: std::sync::Arc<Mutex<Vec<String>>>, // raw requests, arrival order
    stop: std::sync::Arc<AtomicBool>,
}

impl ScriptedServer {
    // One "GET /path?query" per recorded request, arrival order: the request line without the
    // HTTP version, which is the shape a fixture asserts on.
    pub(crate) fn request_lines(&self) -> Vec<String> {
        lock_field(&self.requests)
            .iter()
            .map(|raw| request_line(raw))
            .collect()
    }

    // Every recorded request in full (request line, headers, body), for a test that asserts
    // what a header or body carried and not just where the request went.
    pub(crate) fn raw_requests(&self) -> Vec<String> {
        lock_field(&self.requests).clone()
    }
}

impl Drop for ScriptedServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

// "{METHOD} {target}" — target exactly as sent, query and percent-encoding included.
pub(crate) fn request_line(raw: &str) -> String {
    let line = raw.lines().next().unwrap_or("");
    line.strip_suffix(" HTTP/1.1").unwrap_or(line).to_string()
}

// True while the request line read so far is printable ASCII and spaces, as HTTP requires.
pub(crate) fn request_line_is_text(bytes: &[u8]) -> bool {
    let first_line = bytes
        .iter()
        .position(|b| *b == b'\r' || *b == b'\n')
        .map_or(bytes, |end| &bytes[..end]);
    first_line
        .iter()
        .all(|b| b.is_ascii_graphic() || *b == b' ')
}

// Routes match LONGEST PREFIX of the request line, so one key can pin an exact page
// (`GET /...changelog?maxResults=100&startAt=1`) or cover a whole endpoint whose query is
// percent-encoded. A route answers the same response on EVERY hit.
pub(crate) fn scripted_http_server(routes: Vec<(String, String)>) -> ScriptedServer {
    serve_scripted(one_answer_each(routes), None)
}

// The scripted server, with each route answering its listed responses in turn on successive
// hits and repeating the last one, for a test whose one endpoint must answer differently later.
pub(crate) fn scripted_http_server_in_turn(routes: Vec<(String, Vec<String>)>) -> ScriptedServer {
    serve_scripted(routes, None)
}

fn one_answer_each(routes: Vec<(String, String)>) -> Vec<(String, Vec<String>)> {
    routes
        .into_iter()
        .map(|(route, response)| (route, vec![response]))
        .collect()
}

// The scripted server, holding the first request whose line starts with `held_route` once it is
// recorded: the returned receiver hears that it arrived, and it is answered once the returned
// sender sends or is dropped. While it is held the one server thread serves nothing else, so a
// test can act while production code awaits exactly that request.
pub(crate) fn scripted_http_server_holding(
    routes: Vec<(String, String)>,
    held_route: &str,
) -> (ScriptedServer, Receiver<()>, Sender<()>) {
    let (arrived_sender, arrived) = std::sync::mpsc::channel();
    let (release, release_receiver) = std::sync::mpsc::channel();
    let server = serve_scripted(
        one_answer_each(routes),
        Some((held_route.to_string(), arrived_sender, release_receiver)),
    );
    (server, arrived, release)
}

fn serve_scripted(
    routes: Vec<(String, Vec<String>)>,
    mut hold: Option<(String, Sender<()>, Receiver<()>)>,
) -> ScriptedServer {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let requests = std::sync::Arc::new(Mutex::new(Vec::new()));
    let stop = std::sync::Arc::new(AtomicBool::new(false));
    let recorder = std::sync::Arc::clone(&requests);
    let stopper = std::sync::Arc::clone(&stop);
    let mut hits = vec![0_usize; routes.len()];
    std::thread::spawn(move || 'accept: loop {
        if stopper.load(Ordering::SeqCst) {
            return;
        }
        let mut socket = match listener.accept() {
            Ok((socket, _)) => socket,
            // Nonblocking so the loop keeps checking `stop`; Drop can then end this thread.
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            Err(_) => return,
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request: Vec<u8> = Vec::new();
        let mut buf = [0_u8; 8192];
        // Read until the DECLARED body has arrived: a client may flush headers and body as
        // separate segments, and a single read would then capture a request with no body.
        while let Ok(n) = socket.read(&mut buf) {
            if n == 0 {
                break;
            }
            request.extend_from_slice(&buf[..n]);
            if !request_line_is_text(&request) {
                continue 'accept;
            }
            let text = String::from_utf8_lossy(&request).into_owned();
            if let Some(head_end) = text.find("\r\n\r\n") {
                let declared = text[..head_end]
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
                    .and_then(|l| l.split(':').nth(1))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if request.len() - (head_end + 4) >= declared {
                    break;
                }
            }
        }
        let text = String::from_utf8_lossy(&request).into_owned();
        let tokens: Vec<&str> = text
            .lines()
            .next()
            .unwrap_or("")
            .split_whitespace()
            .collect();
        if tokens.len() != 3 || !tokens[2].starts_with("HTTP/") {
            continue;
        }
        if tokens[0] == "GET" && tokens[1] == "/" {
            let _ = socket.write_all(json_response(404, &json!({})).as_bytes());
            continue;
        }
        let line = request_line(&text);
        lock_field(&recorder).push(text);
        if let Some((_, arrived, release)) =
            hold.take_if(|(route, ..)| line.starts_with(route.as_str()))
        {
            let _ = arrived.send(());
            let _ = release.recv();
        }
        let response = routes
            .iter()
            .enumerate()
            .filter(|(_, (route, _))| line.starts_with(route))
            .max_by_key(|(_, (route, _))| route.len())
            .map(|(i, (_, answers))| {
                let answer = answers[hits[i].min(answers.len() - 1)].clone();
                hits[i] += 1;
                answer
            })
            .unwrap_or_else(|| json_response(404, &json!({})));
        let _ = socket.write_all(response.as_bytes());
    });
    ScriptedServer {
        base: format!("http://127.0.0.1:{port}"),
        requests,
        stop,
    }
}

// Connection: close on every answer, so reqwest opens a FRESH connection per request — which
// is what lets one serial accept loop serve several concurrent in-flight requests correctly.
pub(crate) fn json_response(status: u16, body: &Value) -> String {
    let body = body.to_string();
    format!(
        "HTTP/1.1 {status} Scripted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

pub(crate) const CUSTOM_JIRA_TEST_SCOPE: &str =
    "5c7c9eff3a4c7bcc463024fe78b8882e4ffb84fe6f4c9ad8c5b83d682d6a7e83";

pub(crate) fn expected_jira_build() -> crate::jira_build_config::JiraBuildConfig {
    use crate::jira_build_config::{
        resolve_jira_build_config, JiraBuildConfig, CLIENT_ID_SETTING, RELAY_SETTING,
    };

    let relay_url = std::env::var_os(RELAY_SETTING);
    let client_id = std::env::var_os(CLIENT_ID_SETTING);
    let (expected_relay_url, expected_client_id, expected_scope) =
        match (relay_url.as_deref(), client_id.as_deref()) {
            (None, None) => (
                "https://flowgauge-oauth.zain-gulel.workers.dev",
                "XTuEr2AywnFYoJj2ixf8syDqPPty1Rny",
                "",
            ),
            (Some(relay), Some(id))
                if relay == "https://relay.example.invalid/jira" && id == "fork-test-id" =>
            {
                (
                    "https://relay.example.invalid/jira",
                    "fork-test-id",
                    CUSTOM_JIRA_TEST_SCOPE,
                )
            }
            // Other valid inputs still test the wiring against the original environment.
            _ => {
                return resolve_jira_build_config(relay_url, client_id)
                    .expect("valid Jira settings")
            }
        };

    JiraBuildConfig {
        relay_url: expected_relay_url.into(),
        client_id: expected_client_id.into(),
        credential_scope: expected_scope.into(),
    }
}

// A scratch folder removed on drop, unique per test so parallel test threads never share one.
pub(crate) struct TempDir(pub(crate) PathBuf);

impl TempDir {
    pub(crate) fn new(label: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "flowgauge-usage-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create the temp dir");
        TempDir(path)
    }

    pub(crate) fn home(&self) -> PathBuf {
        let home = self.0.join("home");
        fs::create_dir_all(&home).expect("create the temp home");
        home
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(crate) fn isolated_test_owner() -> Arc<InstanceOwner> {
    let mut nonce = [0_u8; 16];
    getrandom::getrandom(&mut nonce).expect("test lock nonce");
    let path = std::env::temp_dir().join(format!(
        "flowgauge-test-owner-{:x}-{:x}",
        u64::from_le_bytes(nonce[..8].try_into().unwrap()),
        u64::from_le_bytes(nonce[8..].try_into().unwrap())
    ));
    let mut owner = acquire_owner(&path).expect("isolated test owner");
    Arc::get_mut(&mut owner).unwrap().test_cleanup = Some(path);
    owner
}

mod tests;
