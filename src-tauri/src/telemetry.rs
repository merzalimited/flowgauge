// The loopback receiver for Claude Code's telemetry. With its log export pointed at
// http://127.0.0.1:14318/v1/logs, Claude Code posts OTLP/HTTP JSON exports whose
// `claude_code.api_request` records carry the request id a transcript keys its turn by and the
// final output count a transcript can lack. The receiver keeps exactly those two values, one
// `{"requestId","outputTokens"}` line per record in `usage-telemetry.jsonl` beside the usage file,
// and discards every other attribute, the identity ones included, before anything is written.
//
// The listener is open only while the usage store is ready and Recording is On, and never starts
// while a delete is in force: from launch when all hold, after each successful regenerate, and
// after Recording is set back to On. Every 2 s it checks for the store; once the store is gone it
// closes the socket. A pause closes it before it is acknowledged. The listener never deletes the
// spool; only Delete usage data does (`usage/delete.rs`). It serves one connection at a time, each
// within a 5 s deadline, and accepts only a Content-Length-framed, uncompressed JSON POST to
// /v1/logs addressed to this port.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, Shutdown, SocketAddrV4, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::json_lines::json_line;
use crate::sync::lock_field;
use crate::time::epoch_ms;
use crate::usage::{deletion_in_force, recording, store_ready, RecordingState, MAX_VIEW_COUNT};

const TELEMETRY_ADDR: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 14318);
pub(crate) const SPOOL_FILE: &str = "usage-telemetry.jsonl";
const API_REQUEST: &str = "claude_code.api_request";
const ACCEPTED_BODY: &str = r#"{"partialSuccess":{}}"#;
const MAX_HEAD: usize = 8 * 1024;
const MAX_BODY: usize = 4 * 1024 * 1024;
const MAX_SPOOL: u64 = 16 * 1024 * 1024;
const MAX_REQUEST_ID: usize = 64;
const CONNECTION_DEADLINE: Duration = Duration::from_secs(5);
const READ_SLICE: Duration = Duration::from_millis(200);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const ACCEPT_PAUSE: Duration = Duration::from_millis(200);
const IGNORED_PAUSE: Duration = Duration::from_millis(50);
const LOCK_POLL: Duration = Duration::from_millis(10);
const USAGE_FILE_CHECK: Duration = Duration::from_secs(2);

// The listener's state. The default is off, as the usage file is until it is started.
const USAGE_FILE_OFF: u8 = 0;
const LISTENING: u8 = 1;
const PORT_IN_USE: u8 = 2;
const RECORDING_PAUSED: u8 = 3;

#[derive(Default)]
pub(crate) struct TelemetryListener {
    received: AtomicU64,
    rejected: AtomicU64,
    dropped: AtomicU64,
    // Epoch milliseconds of the last spool write; 0 before the first.
    last_received: AtomicU64,
    // The counts regenerate reports for its join of the spool.
    recovered: AtomicU64,
    unmatched: AtomicU64,
    state: AtomicU8,
    // Recording is Paused: set under the spool lock, so no record is appended once it is set, and
    // checked by the accept loop on every turn.
    paused: AtomicBool,
    // Held while the listener binds or closes, so a start never interleaves with a stop.
    transition: Mutex<()>,
    // The accept loop's thread while it runs, which a pause joins.
    serving: Mutex<Option<JoinHandle<()>>>,
    // Held around every spool write, and by regenerate only while it reads the spool and while it
    // compacts it, never while it writes the store.
    pub(crate) spool: Mutex<()>,
}

// `usage_telemetry_status`'s answer. `lastReceived` is null until a record is written, and
// `reason` says why the listener is off.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryStatus {
    listening: bool,
    port: u16,
    received: u64,
    rejected: u64,
    dropped: u64,
    last_received: Option<u64>,
    recovered: u64,
    unmatched: u64,
    reason: Option<&'static str>,
}

impl TelemetryListener {
    // App launch listens when the store is ready and Recording is On. A store it cannot read, or
    // history still waiting to be migrated, leaves the listener off.
    pub(crate) fn launch(self: &Arc<Self>, data_dir: &Path) {
        match recording(data_dir) {
            Ok(RecordingState::On) => self.ensure_started(data_dir),
            Ok(RecordingState::Paused) => self.pause(),
            Ok(RecordingState::NotStarted) | Err(_) => {}
        }
    }

    // Returns only once nothing more can be appended and the socket is closed: a connection in
    // flight ends within its deadline, unwritten.
    pub(crate) fn pause(&self) {
        {
            let _spool = lock_field(&self.spool);
            self.paused.store(true, Ordering::SeqCst);
        }
        let serving = {
            let _transition = lock_field(&self.transition);
            if self.state.load(Ordering::SeqCst) != LISTENING {
                self.state.store(RECORDING_PAUSED, Ordering::SeqCst);
                return;
            }
            lock_field(&self.serving).take()
        };
        // The accept loop sees the flag, closes the socket and records the pause as it ends.
        if let Some(serving) = serving {
            let _ = serving.join();
        }
    }

    // Recording is On again; the caller starts the listener.
    pub(crate) fn resume(&self) {
        self.paused.store(false, Ordering::SeqCst);
        let _transition = lock_field(&self.transition);
        let _ = self.state.compare_exchange(
            RECORDING_PAUSED,
            USAGE_FILE_OFF,
            Ordering::SeqCst,
            Ordering::SeqCst,
        );
    }

    // A no-op while listening; after a stop or a failed bind it binds again.
    pub(crate) fn ensure_started(self: &Arc<Self>, data_dir: &Path) {
        self.start(data_dir, || TcpListener::bind(TELEMETRY_ADDR));
    }

    // `bind` opens the socket, a test seam.
    fn start(self: &Arc<Self>, data_dir: &Path, bind: impl FnOnce() -> io::Result<TcpListener>) {
        let _transition = lock_field(&self.transition);
        if self.state.load(Ordering::SeqCst) == LISTENING {
            return;
        }
        if deletion_in_force(data_dir) {
            return;
        }
        // Nonblocking, so the accept loop can check the store and Recording between connections.
        match bind().and_then(|listener| listener.set_nonblocking(true).map(|()| listener)) {
            Ok(listener) => {
                self.state.store(LISTENING, Ordering::SeqCst);
                let telemetry = Arc::clone(self);
                let data_dir = data_dir.to_path_buf();
                *lock_field(&self.serving) = Some(thread::spawn(move || {
                    serve(listener, &data_dir, &telemetry)
                }));
            }
            Err(_) => self.state.store(PORT_IN_USE, Ordering::SeqCst),
        }
    }

    pub(crate) fn status(&self) -> TelemetryStatus {
        let state = self.state.load(Ordering::SeqCst);
        let last_received = self.last_received.load(Ordering::SeqCst);
        TelemetryStatus {
            listening: state == LISTENING,
            port: TELEMETRY_ADDR.port(),
            received: self.received.load(Ordering::SeqCst),
            rejected: self.rejected.load(Ordering::SeqCst),
            dropped: self.dropped.load(Ordering::SeqCst),
            last_received: (last_received > 0).then_some(last_received),
            recovered: self.recovered.load(Ordering::SeqCst),
            unmatched: self.unmatched.load(Ordering::SeqCst),
            reason: match state {
                USAGE_FILE_OFF => Some("usage-file-off"),
                PORT_IN_USE => Some("port-in-use"),
                RECORDING_PAUSED => Some("recording-paused"),
                _ => None,
            },
        }
    }

    // Appends the export's well-formed api_request records to the spool. The spool lock is waited
    // on until the connection's deadline, as `now` tells the time, pausing through `wait` between
    // tries; a refusal after that counts the records `dropped`.
    fn accept(
        &self,
        data_dir: &Path,
        export: ExportLogsRequest,
        deadline: Instant,
        now: impl Fn() -> Instant,
        wait: impl FnMut(Duration),
    ) -> Reply {
        let (records, rejected) = spool_records(export);
        self.rejected.fetch_add(rejected, Ordering::SeqCst);
        if records.is_empty() {
            return Reply::Accepted;
        }
        let count = records.len() as u64;
        let Some(_spool) = lock_until(&self.spool, deadline, now, wait) else {
            self.dropped.fetch_add(count, Ordering::SeqCst);
            return Reply::Unavailable;
        };
        // Once Recording is paused or the store is gone nothing is written.
        if self.paused.load(Ordering::SeqCst) || !store_ready(data_dir) {
            return Reply::Unavailable;
        }
        let path = data_dir.join(SPOOL_FILE);
        let lines: String = records.iter().map(json_line).collect();
        let written = match fs::metadata(&path) {
            Ok(spool) if spool.len() > MAX_SPOOL => false,
            _ => OpenOptions::new()
                .create(true)
                .read(true)
                .append(true)
                .open(&path)
                .and_then(|mut spool| {
                    // A failed or interrupted earlier append can leave a partial last line; the
                    // records start on a fresh line so that fragment cannot swallow the first.
                    let mut last = *b"\n";
                    if spool.metadata()?.len() > 0 {
                        spool.seek(SeekFrom::End(-1))?;
                        spool.read_exact(&mut last)?;
                    }
                    if last != *b"\n" {
                        spool.write_all(b"\n")?;
                    }
                    spool.write_all(lines.as_bytes())
                })
                .is_ok(),
        };
        if !written {
            self.dropped.fetch_add(count, Ordering::SeqCst);
            return Reply::Unavailable;
        }
        self.received.fetch_add(count, Ordering::SeqCst);
        self.last_received
            .store(epoch_ms(Some(SystemTime::now())), Ordering::SeqCst);
        Reply::Accepted
    }

    // Regenerate's counts from the join it ran last.
    pub(crate) fn record_join(&self, recovered: u64, unmatched: u64) {
        self.recovered.store(recovered, Ordering::SeqCst);
        self.unmatched.store(unmatched, Ordering::SeqCst);
    }
}

// What `read_spool` read: the records and the bytes they came from.
pub(crate) struct SpoolRead {
    pub(crate) records: Vec<SpoolRecord>,
    pub(crate) bytes: Vec<u8>,
}

// What the spool holds beyond an earlier read's bytes.
pub(crate) enum SpoolTail {
    Appended(Vec<SpoolRecord>),
    // The spool is missing, or no longer begins with the earlier read's bytes.
    Replaced,
}

// The spool's records in arrival order, or None when there is no spool.
pub(crate) fn read_spool(data_dir: &Path) -> io::Result<Option<SpoolRead>> {
    match fs::read(data_dir.join(SPOOL_FILE)) {
        Ok(bytes) => Ok(Some(SpoolRead {
            records: spool_lines(&bytes),
            bytes,
        })),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

// The records appended after `prefix`, the bytes an earlier read returned, while the spool still
// begins with exactly those bytes.
pub(crate) fn read_spool_tail(data_dir: &Path, prefix: &[u8]) -> io::Result<SpoolTail> {
    match fs::read(data_dir.join(SPOOL_FILE)) {
        Ok(bytes) if bytes.starts_with(prefix) => {
            Ok(SpoolTail::Appended(spool_lines(&bytes[prefix.len()..])))
        }
        Ok(_) => Ok(SpoolTail::Replaced),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(SpoolTail::Replaced),
        Err(error) => Err(error),
    }
}

// A line the receiver would not have written is skipped, and of two lines for one request id the
// later stands, in its place.
fn spool_lines(bytes: &[u8]) -> Vec<SpoolRecord> {
    let mut records: Vec<SpoolRecord> = bytes
        .split(|&byte| byte == b'\n')
        .filter_map(|line| serde_json::from_slice::<SpoolRecord>(line).ok())
        .filter(|record| {
            is_request_id(&record.request_id) && record.output_tokens <= MAX_VIEW_COUNT
        })
        .collect();
    let mut later = HashSet::new();
    records.reverse();
    records.retain(|record| later.insert(record.request_id.clone()));
    records.reverse();
    records
}

// The accept loop, after listen_for_callback in jira/oauth.rs: blocking socket I/O on its own thread,
// one connection at a time, until Recording is paused or the store is gone.
fn serve(listener: TcpListener, data_dir: &Path, telemetry: &TelemetryListener) {
    let mut next_check = Instant::now() + USAGE_FILE_CHECK;
    loop {
        if telemetry.paused.load(Ordering::SeqCst) || Instant::now() >= next_check {
            let _transition = lock_field(&telemetry.transition);
            // Read again under the lock, so a pause waiting on it is reported as the reason.
            let stop = if telemetry.paused.load(Ordering::SeqCst) {
                Some(RECORDING_PAUSED)
            } else if !store_ready(data_dir) {
                Some(USAGE_FILE_OFF)
            } else {
                None
            };
            if let Some(state) = stop {
                drop(listener);
                telemetry.state.store(state, Ordering::SeqCst);
                return;
            }
            next_check = Instant::now() + USAGE_FILE_CHECK;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                // A pause after an empty or refused connection, so a local flood of them cannot
                // busy-spin the loop.
                if serve_connection(stream, data_dir, telemetry) != Some(Reply::Accepted) {
                    thread::sleep(IGNORED_PAUSE);
                }
            }
            // No connection waiting, or one that failed before it was accepted.
            Err(_) => thread::sleep(ACCEPT_PAUSE),
        }
    }
}

// Answers one connection within its deadline; None when it ends before a whole request arrives,
// which is dropped unanswered.
fn serve_connection(
    mut stream: TcpStream,
    data_dir: &Path,
    telemetry: &TelemetryListener,
) -> Option<Reply> {
    let deadline = Instant::now() + CONNECTION_DEADLINE;
    // Blocking reads with a timeout, whatever mode the accepted socket inherits on this platform
    // (see listen_for_callback).
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
    let reply = answer(
        &mut stream,
        data_dir,
        telemetry,
        deadline,
        Instant::now,
        thread::sleep,
    )?;
    if stream.write_all(reply.response().as_bytes()).is_ok() {
        // Reads on until the client closes, within the same deadline: request bytes left unread
        // would turn the close into a reset that can discard the reply before the client reads it.
        let _ = stream.shutdown(Shutdown::Write);
        let mut unread = Vec::new();
        while read_more(&mut stream, &mut unread, deadline).is_some() {
            unread.clear();
        }
    }
    Some(reply)
}

fn answer(
    stream: &mut TcpStream,
    data_dir: &Path,
    telemetry: &TelemetryListener,
    deadline: Instant,
    now: impl Fn() -> Instant,
    wait: impl FnMut(Duration),
) -> Option<Reply> {
    let mut bytes = Vec::new();
    let head_end = loop {
        if let Some(at) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
        if bytes.len() >= MAX_HEAD {
            return Some(Reply::HeadersTooLarge);
        }
        read_more(stream, &mut bytes, deadline)?;
    };
    if head_end > MAX_HEAD {
        return Some(Reply::HeadersTooLarge);
    }
    let body_end = match body_length(&bytes[..head_end - 4]) {
        Ok(length) => head_end + length,
        Err(reply) => return Some(reply),
    };
    while bytes.len() < body_end {
        read_more(stream, &mut bytes, deadline)?;
    }
    Some(match serde_json::from_slice(&bytes[head_end..body_end]) {
        Ok(export) => telemetry.accept(data_dir, export, deadline, now, wait),
        Err(_) => Reply::BadRequest,
    })
}

// Checks the request line and headers in the order the refusals are ranked, and returns the
// body's declared length.
fn body_length(head: &[u8]) -> Result<usize, Reply> {
    let head = std::str::from_utf8(head).map_err(|_| Reply::BadRequest)?;
    let mut lines = head.split("\r\n");
    let request_line: Vec<&str> = lines.next().unwrap_or_default().split(' ').collect();
    let mut fields = Vec::new();
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(Reply::BadRequest)?;
        if name.is_empty() || !name.bytes().all(is_token_byte) || value.contains(['\r', '\n']) {
            return Err(Reply::BadRequest);
        }
        fields.push((name, value.trim_matches([' ', '\t'])));
    }
    let [method, target, version] = request_line[..] else {
        return Err(Reply::BadRequest);
    };
    if target.contains(['\r', '\n']) || !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
        return Err(Reply::BadRequest);
    }
    if method != "POST" || target != "/v1/logs" {
        return Err(Reply::NotFound);
    }
    if !matches!(values(&fields, "host")[..], [host] if is_telemetry_host(host)) {
        return Err(Reply::BadRequest);
    }
    if !values(&fields, "transfer-encoding").is_empty() {
        return Err(Reply::LengthRequired);
    }
    if !values(&fields, "content-encoding").is_empty() {
        return Err(Reply::UnsupportedMediaType);
    }
    // A web page can send application/json here only after a CORS preflight, which the 404 to
    // OPTIONS refuses.
    if !matches!(values(&fields, "content-type")[..], [content_type] if is_json(content_type)) {
        return Err(Reply::UnsupportedMediaType);
    }
    let length = match values(&fields, "content-length")[..] {
        [] => return Err(Reply::LengthRequired),
        [length] if !length.is_empty() && length.bytes().all(|byte| byte.is_ascii_digit()) => {
            length
        }
        _ => return Err(Reply::BadRequest),
    };
    // Digits only, so a failed parse is a length past usize.
    match length.parse() {
        Ok(length) if length <= MAX_BODY => Ok(length),
        _ => Err(Reply::TooLarge),
    }
}

fn values<'a>(fields: &[(&str, &'a str)], name: &str) -> Vec<&'a str> {
    fields
        .iter()
        .filter(|(field, _)| field.eq_ignore_ascii_case(name))
        .map(|&(_, value)| value)
        .collect()
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte)
}

// Compared with the fixed port, never the bound one: a page whose name resolves to this machine
// (DNS rebinding) sends its own name.
fn is_telemetry_host(host: &str) -> bool {
    matches!(
        host.split_once(':'),
        Some(("127.0.0.1" | "localhost", port)) if port == TELEMETRY_ADDR.port().to_string()
    )
}

// The media type's essence, parameters allowed.
fn is_json(content_type: &str) -> bool {
    let essence = content_type
        .split_once(';')
        .map_or(content_type, |(essence, _)| essence);
    essence
        .trim_matches([' ', '\t'])
        .eq_ignore_ascii_case("application/json")
}

// Appends the next bytes the client sends, waiting in slices of READ_SLICE; None once the deadline
// passes or the client closes.
fn read_more(stream: &mut TcpStream, bytes: &mut Vec<u8>, deadline: Instant) -> Option<()> {
    let mut chunk = [0u8; 16 * 1024];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        let _ = stream.set_read_timeout(Some(left.min(READ_SLICE)));
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(read) => {
                bytes.extend_from_slice(&chunk[..read]);
                return Some(());
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock
                        | io::ErrorKind::TimedOut
                        | io::ErrorKind::Interrupted
                ) => {}
            Err(_) => return None,
        }
    }
}

// std's Mutex has no timed lock, so the wait polls. A poisoned lock guards no data.
fn lock_until(
    lock: &Mutex<()>,
    deadline: Instant,
    now: impl Fn() -> Instant,
    mut wait: impl FnMut(Duration),
) -> Option<MutexGuard<'_, ()>> {
    loop {
        match lock.try_lock() {
            Ok(guard) => return Some(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) => {
                let left = deadline.saturating_duration_since(now());
                if left.is_zero() {
                    return None;
                }
                wait(left.min(LOCK_POLL));
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Reply {
    Accepted,
    BadRequest,
    NotFound,
    LengthRequired,
    TooLarge,
    UnsupportedMediaType,
    HeadersTooLarge,
    Unavailable,
}

impl Reply {
    // Every reply closes the connection and carries no CORS header.
    fn response(self) -> String {
        let status = match self {
            Reply::Accepted => {
                return format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ACCEPTED_BODY}",
                    ACCEPTED_BODY.len()
                )
            }
            Reply::BadRequest => "400 Bad Request",
            Reply::NotFound => "404 Not Found",
            Reply::LengthRequired => "411 Length Required",
            Reply::TooLarge => "413 Content Too Large",
            Reply::UnsupportedMediaType => "415 Unsupported Media Type",
            Reply::HeadersTooLarge => "431 Request Header Fields Too Large",
            Reply::Unavailable => "503 Service Unavailable",
        };
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    }
}

// The OTLP/HTTP JSON export, reduced to what choosing a record needs: resources, scopes and every
// other field are skipped by the parser and never held.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportLogsRequest {
    #[serde(default)]
    resource_logs: Vec<ResourceLogs>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceLogs {
    #[serde(default)]
    scope_logs: Vec<ScopeLogs>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeLogs {
    #[serde(default)]
    log_records: Vec<LogRecord>,
}

#[derive(Deserialize)]
struct LogRecord {
    body: Option<AnyValue>,
    #[serde(default)]
    attributes: Vec<KeyValue>,
}

#[derive(Deserialize)]
struct KeyValue {
    key: String,
    #[serde(default)]
    value: AnyValue,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnyValue {
    string_value: Option<String>,
    int_value: Option<Value>,
}

// A spool line: the only two values kept from a record.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpoolRecord {
    pub(crate) request_id: String,
    pub(crate) output_tokens: u64,
}

// The export's api_request records as spool lines, and the number whose id or count is malformed.
// Records of every other event are passed over.
fn spool_records(export: ExportLogsRequest) -> (Vec<SpoolRecord>, u64) {
    let mut records = Vec::new();
    let mut rejected = 0;
    let api_requests = export
        .resource_logs
        .into_iter()
        .flat_map(|resource| resource.scope_logs)
        .flat_map(|scope| scope.log_records)
        .filter(|record| {
            record
                .body
                .as_ref()
                .and_then(|body| body.string_value.as_deref())
                == Some(API_REQUEST)
        });
    for record in api_requests {
        match spool_record(&record.attributes) {
            Some(line) => records.push(line),
            None => rejected += 1,
        }
    }
    (records, rejected)
}

fn spool_record(attributes: &[KeyValue]) -> Option<SpoolRecord> {
    let request_id = attribute(attributes, "request_id")?.string_value.as_ref()?;
    if !is_request_id(request_id) {
        return None;
    }
    // OTLP JSON writes an int64 as a number or a decimal string. A count the Usage view cannot read
    // exactly is rejected like a malformed one.
    let output_tokens = match attribute(attributes, "output_tokens")?.int_value.as_ref()? {
        Value::Number(number) => number.as_u64()?,
        Value::String(digits)
            if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            digits.parse().ok()?
        }
        _ => return None,
    };
    if output_tokens > MAX_VIEW_COUNT {
        return None;
    }
    Some(SpoolRecord {
        request_id: request_id.clone(),
        output_tokens,
    })
}

fn is_request_id(request_id: &str) -> bool {
    (1..=MAX_REQUEST_ID).contains(&request_id.len())
        && request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

// The value of the one attribute named `key`; none when it is missing or repeated.
fn attribute<'a>(attributes: &'a [KeyValue], key: &str) -> Option<&'a AnyValue> {
    let mut named = attributes.iter().filter(|attribute| attribute.key == key);
    let first = named.next()?;
    named.next().is_none().then_some(&first.value)
}

#[cfg(test)]
mod tests;
