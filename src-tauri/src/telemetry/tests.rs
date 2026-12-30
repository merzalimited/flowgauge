use super::*;
use crate::test_support::TempDir;
use crate::usage::ready_store;
use crate::usage::set_recording;
use crate::usage::UsageLocks;
use serde_json::json;
use std::cell::Cell;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::net::TcpStream;
use std::thread;
use std::time::Instant;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../fixtures/usage-telemetry/otlp-logs.json"
);
// The fixture's one api_request record whose id and count are both well formed; the count is
// the fixture's intValue string "483".
const FIXTURE_LINE: &str =
    "{\"requestId\":\"req_01SyntheticFixtureTurnA1\",\"outputTokens\":483}\n";

// A listener on an ephemeral loopback port over a data folder whose usage file is started.
struct Receiver {
    dir: TempDir,
    telemetry: Arc<TelemetryListener>,
    port: u16,
}

impl Receiver {
    fn start(label: &str) -> Self {
        let dir = TempDir::new(label);
        ready_store(&dir.0);
        let telemetry = Arc::new(TelemetryListener::default());
        let port = listen(&telemetry, &dir.0);
        Receiver {
            dir,
            telemetry,
            port,
        }
    }

    fn spool(&self) -> Option<String> {
        fs::read_to_string(self.dir.0.join(SPOOL_FILE)).ok()
    }

    fn status(&self) -> Value {
        serde_json::to_value(self.telemetry.status()).unwrap()
    }
}

// The start path with an ephemeral port in place of 14318; 0 when it bound nothing.
fn listen(telemetry: &Arc<TelemetryListener>, data_dir: &Path) -> u16 {
    let port = Cell::new(0);
    telemetry.start(data_dir, || {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        port.set(listener.local_addr()?.port());
        Ok(listener)
    });
    port.get()
}

fn fixture() -> Vec<u8> {
    fs::read(FIXTURE).unwrap()
}

// A request with the headers a valid export carries; each change replaces a header's value,
// removes it (None) or adds a header the set lacks.
fn request(start: &str, body: &[u8], changes: &[(&str, Option<&str>)]) -> Vec<u8> {
    let length = body.len().to_string();
    let mut headers = vec![
        ("Host", "127.0.0.1:14318"),
        ("Content-Type", "application/json"),
        ("Content-Length", length.as_str()),
    ];
    for &(name, value) in changes {
        headers.retain(|&(header, _)| header != name);
        headers.extend(value.map(|value| (name, value)));
    }
    let mut text = format!("{start}\r\n");
    for (name, value) in headers {
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    text.push_str("\r\n");
    let mut bytes = text.into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

fn export(body: &[u8], changes: &[(&str, Option<&str>)]) -> Vec<u8> {
    request("POST /v1/logs HTTP/1.1", body, changes)
}

// Sends the request and reads the reply to the end, which the receiver's close marks.
fn exchange(port: u16, request: &[u8]) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect to the receiver");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream.write_all(request).expect("send the request");
    let mut reply = Vec::new();
    stream.read_to_end(&mut reply).expect("read the reply");
    String::from_utf8(reply).unwrap()
}

fn assert_status(reply: &str, status: u16) {
    assert!(
        reply.starts_with(&format!("HTTP/1.1 {status} ")),
        "expected {status}, got {reply:?}"
    );
}

// An api_request record carrying only the given request_id and output_tokens values.
fn api_request(request_id: Option<Value>, output_tokens: Option<Value>) -> Value {
    let mut attributes = Vec::new();
    if let Some(value) = request_id {
        attributes.push(json!({ "key": "request_id", "value": value }));
    }
    if let Some(value) = output_tokens {
        attributes.push(json!({ "key": "output_tokens", "value": value }));
    }
    json!({ "body": { "stringValue": "claude_code.api_request" }, "attributes": attributes })
}

fn logs(records: &[Value]) -> Vec<u8> {
    json!({ "resourceLogs": [{ "scopeLogs": [{ "logRecords": records }] }] })
        .to_string()
        .into_bytes()
}

fn text(value: &str) -> Option<Value> {
    Some(json!({ "stringValue": value }))
}

fn int(value: Value) -> Option<Value> {
    Some(json!({ "intValue": value }))
}

// The named anti-regression test for the trust perimeter. Mutation: write any attribute
// beyond the request id and output count to the spool.
#[test]
fn telemetry_receiver_drops_identity_attributes_at_the_boundary() {
    let receiver = Receiver::start("telemetry-identity");
    let body = fixture();
    let sent = String::from_utf8(body.clone()).unwrap();
    let forbidden = ["user.", "organization.", "@", "session", "model"];
    for text in forbidden {
        assert!(sent.contains(text), "the fixture carries {text}");
    }
    for key in [
        "user.id",
        "user.email",
        "user.account_uuid",
        "user.account_id",
        "organization.id",
    ] {
        assert!(
            sent.contains(&format!("\"{key}\"")),
            "the fixture carries {key}"
        );
    }

    assert_status(&exchange(receiver.port, &export(&body, &[])), 200);

    let spool = receiver.spool().expect("the spool was written");
    for line in spool.lines() {
        let record: Value = serde_json::from_str(line).unwrap();
        let mut keys: Vec<&String> = record.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["outputTokens", "requestId"]);
    }
    for text in forbidden {
        assert!(!spool.contains(text), "the spool holds {text}: {spool}");
    }
    assert_eq!(spool, FIXTURE_LINE);
}

// Mutation: restart the connection's deadline on every read.
#[test]
fn receiver_bounds_each_connection() {
    let receiver = Receiver::start("telemetry-slow");
    let started = Instant::now();
    let mut slow = TcpStream::connect(("127.0.0.1", receiver.port)).unwrap();
    slow.set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    let mut byte = [0u8; 1];
    let closed = loop {
        if started.elapsed() > Duration::from_secs(10) {
            break false;
        }
        if slow.write_all(b"P").is_err() {
            break true;
        }
        match slow.read(&mut byte) {
            Ok(0) => break true,
            Ok(_) => panic!("a request that never ends was answered"),
            Err(error) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => break true,
        }
    };
    let elapsed = started.elapsed();
    assert!(
        closed && elapsed < Duration::from_secs(6),
        "closed {closed} after {elapsed:?}"
    );

    assert_status(&exchange(receiver.port, &export(&fixture(), &[])), 200);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
}

// Mutation: drop the header cap, or set it below 8 KiB.
#[test]
fn receiver_caps_header_bytes() {
    let receiver = Receiver::start("telemetry-head");
    let body = fixture();
    let padded = |length: usize| {
        let padding = "a".repeat(length);
        export(&body, &[("X-Padding", Some(&padding))])
    };
    let unpadded_head = padded(0).len() - body.len();

    // 9 KiB before any end of headers, and a head one byte past 8 KiB.
    assert_status(&exchange(receiver.port, &padded(9 * 1024)), 431);
    assert_status(
        &exchange(receiver.port, &padded(8 * 1024 - unpadded_head + 1)),
        431,
    );
    assert_eq!(receiver.spool(), None);

    assert_status(
        &exchange(receiver.port, &padded(8 * 1024 - unpadded_head)),
        200,
    );
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
}

// Mutation: match the path by prefix, or serve any method.
#[test]
fn receiver_serves_only_post_v1_logs() {
    let receiver = Receiver::start("telemetry-route");
    let body = fixture();
    for start in [
        "GET /v1/logs HTTP/1.1",
        "OPTIONS /v1/logs HTTP/1.1",
        "PUT /v1/logs HTTP/1.1",
        "POST /v1/metrics HTTP/1.1",
        "POST /v1/logs/ HTTP/1.1",
        "POST /v1/logs?x=1 HTTP/1.1",
        "GET / HTTP/1.1",
    ] {
        let reply = exchange(receiver.port, &request(start, &body, &[]));
        assert_status(&reply, 404);
        assert!(
            !reply.to_ascii_lowercase().contains("access-control"),
            "{start} got {reply:?}"
        );
    }
    assert_eq!(receiver.spool(), None);
}

// Mutation: skip the Host check, or compare it against the bound port.
#[test]
fn receiver_checks_host() {
    let receiver = Receiver::start("telemetry-host");
    let body = fixture();
    let bound = format!("127.0.0.1:{}", receiver.port);
    for host in [
        Some("evil.example:14318"),
        None,
        Some(bound.as_str()),
        Some("127.0.0.1:4318"),
        Some("127.0.0.1"),
    ] {
        let reply = exchange(receiver.port, &export(&body, &[("Host", host)]));
        assert_status(&reply, 400);
    }
    assert_eq!(receiver.spool(), None);

    let reply = exchange(
        receiver.port,
        &export(&body, &[("Host", Some("localhost:14318"))]),
    );
    assert_status(&reply, 200);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
}

// Mutation: read Content-Length while ignoring Transfer-Encoding or Content-Encoding.
#[test]
fn receiver_requires_content_length_framing() {
    let receiver = Receiver::start("telemetry-framing");
    let body = fixture();
    let signed = format!("+{}", body.len());
    for (change, status) in [
        (("Transfer-Encoding", Some("chunked")), 411),
        (("Content-Encoding", Some("gzip")), 415),
        (("Content-Length", None), 411),
        (("Content-Length", Some(signed.as_str())), 400),
    ] {
        let reply = exchange(receiver.port, &export(&body, &[change]));
        assert_status(&reply, status);
    }
    assert_eq!(receiver.spool(), None);
}

// Mutation: compare the whole Content-Type, or look for application/json anywhere in it.
#[test]
fn receiver_matches_content_type_essence() {
    let receiver = Receiver::start("telemetry-type");
    let body = fixture();
    for content_type in [
        Some("text/plain; application/json"),
        Some("application/jsonl"),
        None,
    ] {
        let reply = exchange(
            receiver.port,
            &export(&body, &[("Content-Type", content_type)]),
        );
        assert_status(&reply, 415);
    }
    assert_eq!(receiver.spool(), None);

    let reply = exchange(
        receiver.port,
        &export(
            &body,
            &[("Content-Type", Some("application/JSON; charset=utf-8"))],
        ),
    );
    assert_status(&reply, 200);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
}

// Mutation: raise or drop the 4 MiB body cap, or write before the body parses.
#[test]
fn receiver_rejects_oversize_and_malformed_bodies() {
    let receiver = Receiver::start("telemetry-body");
    let four_mib = 4 * 1024 * 1024;
    let over = (four_mib + 1).to_string();
    // The headers alone: an oversize body is refused before it is sent.
    let reply = exchange(
        receiver.port,
        &export(b"", &[("Content-Length", Some(&over))]),
    );
    assert_status(&reply, 413);

    let body = fixture();
    for malformed in [
        &body[..body.len() - 2],
        b"not json".as_slice(),
        br#"{"resourceLogs":"none"}"#.as_slice(),
    ] {
        assert_status(&exchange(receiver.port, &export(malformed, &[])), 400);
    }
    assert_eq!(receiver.spool(), None);

    let mut largest = body.clone();
    largest.resize(four_mib, b' ');
    assert_status(&exchange(receiver.port, &export(&largest, &[])), 200);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
}

// Mutation: read intValue only as a JSON number, or only as a string.
#[test]
fn receiver_accepts_int_values_as_number_or_string() {
    let receiver = Receiver::start("telemetry-int");
    let as_string = String::from_utf8(fixture()).unwrap();
    assert_eq!(as_string.matches(r#""intValue": "483""#).count(), 1);
    let as_number = as_string.replace(r#""intValue": "483""#, r#""intValue": 44"#);

    assert_status(
        &exchange(receiver.port, &export(as_string.as_bytes(), &[])),
        200,
    );
    assert_status(
        &exchange(receiver.port, &export(as_number.as_bytes(), &[])),
        200,
    );

    assert_eq!(
        receiver.spool().unwrap(),
        format!("{FIXTURE_LINE}{{\"requestId\":\"req_01SyntheticFixtureTurnA1\",\"outputTokens\":44}}\n")
    );
    assert_eq!(receiver.status()["received"], 2);
}

// Mutation: skip the request id's bounds, or accept a count that is not a non-negative integer.
#[test]
fn receiver_drops_malformed_ids_and_counts() {
    let receiver = Receiver::start("telemetry-malformed");
    // The fixture's record without a request_id and its record with a 70-byte one.
    assert_status(&exchange(receiver.port, &export(&fixture(), &[])), 200);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
    assert_eq!(receiver.status()["rejected"], 2);

    let longest = format!("req_{}", "a".repeat(60));
    let too_long = format!("req_{}", "a".repeat(61));
    let duplicated = json!({
        "body": { "stringValue": "claude_code.api_request" },
        "attributes": [
            { "key": "request_id", "value": { "stringValue": "req_first" } },
            { "key": "request_id", "value": { "stringValue": "req_second" } },
            { "key": "output_tokens", "value": { "intValue": 3 } }
        ]
    });
    let malformed = [
        api_request(text(&too_long), int(json!(7))),
        api_request(text(""), int(json!(7))),
        api_request(text("req_dot.id"), int(json!(7))),
        api_request(text("req_at@id"), int(json!(7))),
        api_request(text("req_space id"), int(json!(7))),
        api_request(int(json!(5)), int(json!(7))),
        api_request(text("req_negative"), int(json!(-1))),
        api_request(text("req_fraction"), int(json!(1.5))),
        api_request(text("req_fraction_text"), int(json!("1.5"))),
        api_request(text("req_negative_text"), int(json!("-3"))),
        api_request(text("req_signed_text"), int(json!("+3"))),
        api_request(text("req_empty_text"), int(json!(""))),
        api_request(text("req_string_count"), text("7")),
        api_request(text("req_no_count"), None),
        duplicated,
    ];
    let mut records = malformed.to_vec();
    records.push(api_request(text(&longest), int(json!(7))));
    assert_status(&exchange(receiver.port, &export(&logs(&records), &[])), 200);

    assert_eq!(
        receiver.spool().unwrap(),
        format!("{FIXTURE_LINE}{{\"requestId\":\"{longest}\",\"outputTokens\":7}}\n")
    );
    assert_eq!(receiver.status()["rejected"], 2 + malformed.len());
    assert_eq!(receiver.status()["received"], 2);
}

// The Usage view reads no count above Number.MAX_SAFE_INTEGER, 2^53 - 1. Mutation: accept a
// count above it, sent as a number or as a decimal string.
#[test]
fn receiver_drops_counts_the_usage_view_cannot_read() {
    let receiver = Receiver::start("telemetry-unsafe-count");
    let records = [
        api_request(text("req_unsafe"), int(json!(9_007_199_254_740_992_u64))),
        api_request(text("req_unsafe_text"), int(json!("9007199254740992"))),
        api_request(text("req_safe"), int(json!(9_007_199_254_740_991_u64))),
    ];
    assert_status(&exchange(receiver.port, &export(&logs(&records), &[])), 200);

    assert_eq!(
        receiver.spool().as_deref(),
        Some("{\"requestId\":\"req_safe\",\"outputTokens\":9007199254740991}\n")
    );
    assert_eq!(receiver.status()["rejected"], 2);
    assert_eq!(receiver.status()["received"], 1);
}

// Mutation: keep a spool line whose count the Usage view cannot read.
#[test]
fn read_spool_skips_counts_the_usage_view_cannot_read() {
    let dir = TempDir::new("telemetry-read-unsafe");
    fs::write(
        dir.0.join(SPOOL_FILE),
        "{\"requestId\":\"req_unsafe\",\"outputTokens\":9007199254740992}\n\
             {\"requestId\":\"req_safe\",\"outputTokens\":9007199254740991}\n",
    )
    .unwrap();
    let records = read_spool(&dir.0).unwrap().unwrap().records;
    let kept: Vec<(&str, u64)> = records
        .iter()
        .map(|record| (record.request_id.as_str(), record.output_tokens))
        .collect();
    assert_eq!(kept, [("req_safe", 9_007_199_254_740_991)]);
}

// Mutation: append without first ending a partial last line.
#[test]
fn append_after_a_partial_line_keeps_every_record() {
    let receiver = Receiver::start("telemetry-partial-line");
    fs::write(
        receiver.dir.0.join(SPOOL_FILE),
        "{\"requestId\":\"req_a\",\"outputTokens\":3}\n{\"requestId\":\"req_c\",\"outputTo",
    )
    .unwrap();
    let records = [api_request(text("req_b"), int(json!(5)))];
    assert_status(&exchange(receiver.port, &export(&logs(&records), &[])), 200);

    let records = read_spool(&receiver.dir.0).unwrap().unwrap().records;
    let kept: Vec<(&str, u64)> = records
        .iter()
        .map(|record| (record.request_id.as_str(), record.output_tokens))
        .collect();
    assert_eq!(kept, [("req_a", 3), ("req_b", 5)]);
    assert_eq!(receiver.status()["received"], 1);
}

// Mutation: drop the 16 MiB spool cap.
#[test]
fn receiver_refuses_when_spool_is_full() {
    let receiver = Receiver::start("telemetry-full");
    let sixteen_mib = 16 * 1024 * 1024;
    let spool = receiver.dir.0.join(SPOOL_FILE);
    let file = fs::File::create(&spool).unwrap();
    file.set_len(sixteen_mib + 1).unwrap();

    assert_status(&exchange(receiver.port, &export(&fixture(), &[])), 503);
    assert_eq!(fs::metadata(&spool).unwrap().len(), sixteen_mib + 1);
    assert_eq!(receiver.status()["dropped"], 1);
    assert_eq!(receiver.status()["received"], 0);

    file.set_len(sixteen_mib).unwrap();
    // The seeded spool ends like a real one, in a newline.
    (&file).seek(SeekFrom::Start(sixteen_mib - 1)).unwrap();
    (&file).write_all(b"\n").unwrap();
    assert_status(&exchange(receiver.port, &export(&fixture(), &[])), 200);
    assert_eq!(
        fs::metadata(&spool).unwrap().len(),
        sixteen_mib + FIXTURE_LINE.len() as u64
    );
}

// Mutation: accept ignores paused, appending a request already being served when the pause lands.
#[test]
fn accept_refuses_once_recording_is_paused() {
    let dir = TempDir::new("telemetry-accept-paused");
    ready_store(&dir.0);
    let telemetry = TelemetryListener::default();
    let body = fixture();
    let deadline = || Instant::now() + CONNECTION_DEADLINE;
    let export = || serde_json::from_slice::<ExportLogsRequest>(&body).unwrap();
    let spool = || fs::read_to_string(dir.0.join(SPOOL_FILE)).unwrap();

    assert!(
        telemetry.accept(&dir.0, export(), deadline(), Instant::now, thread::sleep)
            == Reply::Accepted
    );
    assert_eq!(spool(), FIXTURE_LINE);

    telemetry.paused.store(true, Ordering::SeqCst);
    assert!(
        telemetry.accept(&dir.0, export(), deadline(), Instant::now, thread::sleep)
            == Reply::Unavailable
    );
    assert_eq!(spool(), FIXTURE_LINE);
}

// The paused check sits under the spool lock, so a pause that lands while an accept waits on it
// still refuses that accept. Mutation: check paused before taking the spool lock.
#[test]
fn accept_waiting_on_the_spool_lock_refuses_a_pause_set_meanwhile() {
    let dir = TempDir::new("telemetry-accept-paused-waiting");
    ready_store(&dir.0);
    let telemetry = TelemetryListener::default();
    let fixture_body = fixture();
    let fixture_export = serde_json::from_slice::<ExportLogsRequest>(&fixture_body).unwrap();
    let deadline = Instant::now() + CONNECTION_DEADLINE;
    assert!(
        telemetry.accept(
            &dir.0,
            fixture_export,
            deadline,
            Instant::now,
            thread::sleep
        ) == Reply::Accepted
    );
    let spool = || fs::read_to_string(dir.0.join(SPOOL_FILE)).unwrap();
    assert_eq!(spool(), FIXTURE_LINE);
    let rejected_before = telemetry.rejected.load(Ordering::SeqCst);

    // A malformed record, counted before the lock is taken, marks the accept as under way.
    let body = logs(&[
        api_request(None, int(json!(1))),
        api_request(text("req_01SyntheticPausedWait"), int(json!(7))),
    ]);
    let export = serde_json::from_slice::<ExportLogsRequest>(&body).unwrap();
    let deadline = Instant::now() + CONNECTION_DEADLINE;
    let held = telemetry.spool.lock().unwrap();
    let reply = thread::scope(|scope| {
        let accepting =
            scope.spawn(|| telemetry.accept(&dir.0, export, deadline, Instant::now, thread::sleep));
        while telemetry.rejected.load(Ordering::SeqCst) == rejected_before
            && Instant::now() < deadline
        {
            thread::yield_now();
        }
        assert_eq!(
            telemetry.rejected.load(Ordering::SeqCst),
            rejected_before + 1
        );
        telemetry.paused.store(true, Ordering::SeqCst);
        drop(held);
        accepting.join().unwrap()
    });
    assert!(reply == Reply::Unavailable);
    assert_eq!(spool(), FIXTURE_LINE);
}

// Mutation: refuse at once while the spool lock is held, wait on it without a bound, or have
// `answer` hand the wait a deadline earlier or later than the connection's own.
#[test]
fn receiver_waits_on_the_spool_lock_until_its_deadline() {
    let receiver = Receiver::start("telemetry-lock");
    let body = fixture();
    let export_logs = || serde_json::from_slice::<ExportLogsRequest>(&body).unwrap();
    let accept = |deadline, now: &dyn Fn() -> Instant, wait: &mut dyn FnMut(Duration)| {
        receiver
            .telemetry
            .accept(&receiver.dir.0, export_logs(), deadline, now, wait)
    };

    let mut held = Some(receiver.telemetry.spool.lock().unwrap());
    let mut waits = 0;
    let reply = accept(
        Instant::now() + CONNECTION_DEADLINE,
        &Instant::now,
        &mut |_| {
            waits += 1;
            drop(held.take());
        },
    );
    assert!(reply == Reply::Accepted);
    assert_eq!(waits, 1);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));

    let held = receiver.telemetry.spool.lock().unwrap();
    let mut waits = 0;
    let deadline = Instant::now();
    let reply = accept(deadline, &|| deadline, &mut |_| waits += 1);
    assert!(reply == Reply::Unavailable);
    assert_eq!(waits, 0);
    assert_eq!(receiver.status()["dropped"], 1);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    client.write_all(&export(&body, &[])).unwrap();
    let (mut stream, _) = listener.accept().unwrap();
    // An earlier or later deadline changes the pauses.
    let deadline = Instant::now() + CONNECTION_DEADLINE;
    let clock = Cell::new(deadline - LOCK_POLL - Duration::from_millis(1));
    let mut pauses = Vec::new();
    let reply = answer(
        &mut stream,
        &receiver.dir.0,
        &receiver.telemetry,
        deadline,
        || clock.get(),
        |pause| {
            pauses.push(pause);
            clock.set(clock.get() + pause);
        },
    );
    drop(held);
    assert!(reply == Some(Reply::Unavailable));
    assert_eq!(pauses, [LOCK_POLL, Duration::from_millis(1)]);
    assert_eq!(receiver.status()["dropped"], 2);
    assert_eq!(receiver.spool().as_deref(), Some(FIXTURE_LINE));
}

// Mutation: write without checking, under the spool lock, that the usage file is still there.
#[test]
fn receiver_refuses_to_write_once_the_usage_file_is_gone() {
    let dir = TempDir::new("telemetry-gone");
    ready_store(&dir.0);
    let telemetry = TelemetryListener::default();
    let export = serde_json::from_slice::<ExportLogsRequest>(&fixture()).unwrap();
    let mut held = Some(telemetry.spool.lock().unwrap());
    let mut waits = 0;
    let deadline = Instant::now() + CONNECTION_DEADLINE;
    let reply = telemetry.accept(&dir.0, export, deadline, Instant::now, |_| {
        waits += 1;
        remove_store(&dir.0);
        drop(held.take());
    });
    assert!(reply == Reply::Unavailable);
    assert_eq!(waits, 1);
    assert!(!dir.0.join(SPOOL_FILE).exists());
    assert_eq!(telemetry.dropped.load(Ordering::SeqCst), 0);
}

// The store's files; removing them removes the store.
const STORE_FILES: [&str; 3] = ["usage.sqlite3", "usage.sqlite3-wal", "usage.sqlite3-shm"];

fn remove_store(data_dir: &Path) {
    for name in STORE_FILES {
        match fs::remove_file(data_dir.join(name)) {
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            result => result.unwrap(),
        }
    }
}

// Mutation: a once-only start guard, or delete the spool when the store goes.
#[test]
fn listener_stops_and_keeps_the_spool_when_the_store_is_removed() {
    let dir = TempDir::new("telemetry-store-removed");
    ready_store(&dir.0);
    fs::write(dir.0.join(SPOOL_FILE), FIXTURE_LINE).unwrap();
    let telemetry = Arc::new(TelemetryListener::default());
    let port = listen(&telemetry, &dir.0);
    assert_ne!(port, 0);
    assert_eq!(
        listen(&telemetry, &dir.0),
        0,
        "a second start while listening binds nothing"
    );
    let status = || serde_json::to_value(telemetry.status()).unwrap();
    assert_eq!(status()["listening"], true);

    remove_store(&dir.0);
    let waited = Instant::now();
    while status()["listening"] == true && waited.elapsed() < Duration::from_secs(10) {
        thread::sleep(Duration::from_millis(100));
    }
    let spool = || fs::read_to_string(dir.0.join(SPOOL_FILE)).ok();
    assert_eq!(spool().as_deref(), Some(FIXTURE_LINE));
    assert_eq!(status()["listening"], false);
    assert_eq!(status()["reason"], "usage-file-off");
    assert!(
        TcpStream::connect(("127.0.0.1", port)).is_err(),
        "the socket is closed"
    );

    ready_store(&dir.0);
    let port = listen(&telemetry, &dir.0);
    assert_status(&exchange(port, &export(&fixture(), &[])), 200);
    assert_eq!(status()["listening"], true);
    assert_eq!(spool(), Some(FIXTURE_LINE.repeat(2)));
}

// The recovered and unmatched counts described the deleted store and spool, and only a later start
// listens again. Mutations: omit `pause()`; omit `resume()`; omit `record_join(0, 0)`.
#[test]
fn deleting_usage_data_closes_the_listener_and_a_later_start_listens_again() {
    let receiver = Receiver::start("telemetry-delete");
    receiver.telemetry.record_join(3, 2);

    crate::usage::delete_usage_data(&UsageLocks::default(), &receiver.dir.0, &receiver.telemetry)
        .unwrap();

    assert!(
        TcpStream::connect(("127.0.0.1", receiver.port)).is_err(),
        "the socket is closed"
    );
    let status = receiver.status();
    assert_eq!(
        (
            status["listening"].clone(),
            status["reason"].clone(),
            status["recovered"].clone(),
            status["unmatched"].clone()
        ),
        (json!(false), json!("usage-file-off"), json!(0), json!(0))
    );

    ready_store(&receiver.dir.0);
    // A successful Press ends the delete by this rename.
    fs::rename(
        receiver.dir.0.join("usage-deleted"),
        receiver.dir.0.join("usage-delete-ended"),
    )
    .unwrap();
    assert_ne!(listen(&receiver.telemetry, &receiver.dir.0), 0);
    assert_eq!(receiver.status()["listening"], true);
}

// Claude Code 2.1.282's export framing as captured, with Host moved to this port and
// Content-Length recomputed. Mutation: answer without Connection: close, or keep the
// connection open after the reply.
#[test]
fn listener_replays_captured_claude_code_headers() {
    let receiver = Receiver::start("telemetry-replay");
    let body = fixture();
    let mut request = format!(
        "POST /v1/logs HTTP/1.1\r\n\
             Content-Type: application/json\r\n\
             User-Agent: OTel-OTLP-Exporter-JavaScript/0.208.0\r\n\
             Host: 127.0.0.1:14318\r\n\
             Content-Length: {}\r\n\
             Connection: keep-alive\r\n\r\n",
        body.len()
    )
    .into_bytes();
    request.extend_from_slice(&body);

    for _ in 0..2 {
        assert_eq!(
            exchange(receiver.port, &request),
            "HTTP/1.1 200 OK\r\n\
                 Content-Type: application/json\r\n\
                 Content-Length: 21\r\n\
                 Connection: close\r\n\r\n\
                 {\"partialSuccess\":{}}"
        );
    }
    assert_eq!(receiver.spool().unwrap(), FIXTURE_LINE.repeat(2));
    assert_eq!(receiver.status()["received"], 2);
}

// Mutation: bind Ipv4Addr::UNSPECIFIED.
#[test]
fn listener_binds_loopback_only() {
    assert!(TELEMETRY_ADDR.ip().is_loopback());
    assert_eq!(TELEMETRY_ADDR.port(), 14318);
}

// The Recording setting as the store keeps it.
fn stored_recording(data_dir: &Path) -> String {
    rusqlite::Connection::open(data_dir.join("usage.sqlite3"))
        .unwrap()
        .query_row(
            "SELECT value FROM meta WHERE key = 'recording'",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

// A setter's answer, or its failure, as the wire carries it.
fn wire<T: Serialize, E: Serialize>(answer: Result<T, E>) -> Result<Value, Value> {
    answer
        .map(|recording| serde_json::to_value(recording).unwrap())
        .map_err(|failure| serde_json::to_value(failure).unwrap())
}

fn pause(
    lock: &Mutex<()>,
    data_dir: &Path,
    telemetry: &Arc<TelemetryListener>,
) -> Result<Value, Value> {
    wire(set_recording(lock, data_dir, telemetry, false, || {
        panic!("a pause starts no listener")
    }))
}

fn listener_state(telemetry: &TelemetryListener) -> (Value, Value) {
    let status = serde_json::to_value(telemetry.status()).unwrap();
    (status["listening"].clone(), status["reason"].clone())
}

// The pause is acknowledged only once the socket is closed and the connection held open across it
// has ended unwritten, so its last body byte can no longer be appended. Mutation: acknowledge
// before the join, or append a request that completes after the flag is set.
#[test]
fn pause_acknowledges_after_the_socket_closes() {
    let dir = TempDir::new("telemetry-pause");
    ready_store(&dir.0);
    fs::write(dir.0.join(SPOOL_FILE), FIXTURE_LINE).unwrap();
    let telemetry = Arc::new(TelemetryListener::default());
    let port = listen(&telemetry, &dir.0);
    let request = export(&fixture(), &[]);
    let (head, last) = request.split_at(request.len() - 1);
    let mut held = TcpStream::connect(("127.0.0.1", port)).unwrap();
    held.set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    held.write_all(head).unwrap();

    let answer = pause(&Mutex::new(()), &dir.0, &telemetry);
    assert_eq!(answer, Ok(json!({ "recording": "paused" })));
    assert!(
        TcpStream::connect(("127.0.0.1", port)).is_err(),
        "the socket is closed once the pause is acknowledged"
    );
    assert_eq!(
        listener_state(&telemetry),
        (json!(false), json!("recording-paused"))
    );
    let spool = || fs::read_to_string(dir.0.join(SPOOL_FILE)).unwrap();
    assert_eq!(spool(), FIXTURE_LINE);

    // The connection has ended, so the byte may be refused, read as a reset, or answered 503.
    let mut reply = Vec::new();
    if held.write_all(last).is_ok() && held.read_to_end(&mut reply).is_ok() && !reply.is_empty() {
        assert_status(&String::from_utf8(reply).unwrap(), 503);
    }
    assert_eq!(spool(), FIXTURE_LINE);
}

// Mutation: leave a listener that never bound in its port-in-use state.
#[test]
fn pause_from_port_in_use_reports_recording_paused() {
    let dir = TempDir::new("telemetry-pause-port");
    ready_store(&dir.0);
    let telemetry = Arc::new(TelemetryListener::default());
    telemetry.start(&dir.0, || Err(io::Error::from(ErrorKind::AddrInUse)));
    assert_eq!(
        listener_state(&telemetry),
        (json!(false), json!("port-in-use"))
    );
    assert_eq!(
        pause(&Mutex::new(()), &dir.0, &telemetry),
        Ok(json!({ "recording": "paused" }))
    );
    assert_eq!(
        listener_state(&telemetry),
        (json!(false), json!("recording-paused"))
    );
}

// Mutation: hold Paused in memory only.
#[test]
fn recording_persists_across_launch() {
    let dir = TempDir::new("telemetry-pause-persists");
    ready_store(&dir.0);
    assert_eq!(
        pause(
            &Mutex::new(()),
            &dir.0,
            &Arc::new(TelemetryListener::default())
        ),
        Ok(json!({ "recording": "paused" }))
    );
    assert_eq!(stored_recording(&dir.0), "paused");
    let relaunched = Arc::new(TelemetryListener::default());
    relaunched.launch(&dir.0);
    assert_eq!(
        listener_state(&relaunched),
        (json!(false), json!("recording-paused"))
    );
}

// Mutation: resume without starting the listener, or start it before the flag is cleared.
#[test]
fn on_restarts_the_listener() {
    let dir = TempDir::new("telemetry-resume");
    ready_store(&dir.0);
    let telemetry = Arc::new(TelemetryListener::default());
    let paused_port = listen(&telemetry, &dir.0);
    let lock = Mutex::new(());
    assert_eq!(
        pause(&lock, &dir.0, &telemetry),
        Ok(json!({ "recording": "paused" }))
    );
    assert!(TcpStream::connect(("127.0.0.1", paused_port)).is_err());

    let port = Cell::new(0);
    let answer = wire(set_recording(&lock, &dir.0, &telemetry, true, || {
        port.set(listen(&telemetry, &dir.0));
    }));
    assert_eq!(answer, Ok(json!({ "recording": "on" })));
    assert_eq!(stored_recording(&dir.0), "on");
    assert_ne!(port.get(), 0, "resume started the listener");
    assert_eq!(listener_state(&telemetry), (json!(true), Value::Null));
    assert_status(&exchange(port.get(), &export(&fixture(), &[])), 200);
    assert_eq!(
        fs::read_to_string(dir.0.join(SPOOL_FILE)).unwrap(),
        FIXTURE_LINE
    );
}

// Recording On is saved while a delete is in force, but opens nothing. The binder stands in for the
// socket. Mutation: drop the deletion check in `start`.
#[test]
fn a_delete_in_force_keeps_the_listener_closed() {
    let dir = TempDir::new("telemetry-delete-in-force");
    ready_store(&dir.0);
    fs::write(dir.0.join("usage-deleted"), "").unwrap();
    let telemetry = Arc::new(TelemetryListener::default());
    let bound = Cell::new(false);
    let start = || {
        telemetry.start(&dir.0, || {
            bound.set(true);
            Err(io::Error::from(ErrorKind::AddrInUse))
        })
    };

    start();
    assert!(!bound.get(), "a start during a delete binds nothing");
    assert_eq!(
        listener_state(&telemetry),
        (json!(false), json!("usage-file-off")),
        "the state after a start during a delete"
    );

    let lock = Mutex::new(());
    assert_eq!(
        pause(&lock, &dir.0, &telemetry),
        Ok(json!({ "recording": "paused" })),
        "pause during a delete"
    );
    assert_eq!(
        wire(set_recording(&lock, &dir.0, &telemetry, true, start)),
        Ok(json!({ "recording": "on" })),
        "Recording On during a delete"
    );
    assert_eq!(stored_recording(&dir.0), "on", "Recording On is saved");
    assert!(!bound.get(), "Recording On during a delete binds nothing");

    fs::rename(
        dir.0.join("usage-deleted"),
        dir.0.join("usage-delete-ended"),
    )
    .unwrap();
    start();
    assert!(bound.get(), "a start after the delete has ended binds");
}

// With no store there is no setting to change: the answer is not-started, nothing is written and
// the listener is left as it is. Mutation: create a store to hold the setting, or stop the
// listener.
#[test]
fn set_recording_without_a_store_is_not_started() {
    let dir = TempDir::new("telemetry-no-store");
    let telemetry = Arc::new(TelemetryListener::default());
    let port = listen(&telemetry, &dir.0);
    let lock = Mutex::new(());
    assert_eq!(
        pause(&lock, &dir.0, &telemetry),
        Ok(json!({ "recording": "not-started" }))
    );
    assert_eq!(
        wire(set_recording(&lock, &dir.0, &telemetry, true, || {
            panic!("no store, so no listener is started")
        })),
        Ok(json!({ "recording": "not-started" }))
    );
    assert_eq!(
        fs::read_dir(&dir.0).unwrap().count(),
        0,
        "nothing is written"
    );
    assert_eq!(listener_state(&telemetry), (json!(true), Value::Null));
    assert!(
        TcpStream::connect(("127.0.0.1", port)).is_ok(),
        "the socket is open"
    );
}

// Mutation: close the listener after the first removal.
#[test]
fn the_listener_is_closed_before_the_first_removal() {
    let tmp = TempDir::new("delete-listener-closed");
    let data = &tmp.0;
    ready_store(data);
    let telemetry = Arc::new(TelemetryListener::default());
    let port = listen(&telemetry, data);
    TcpStream::connect(("127.0.0.1", port)).expect("the listener is open before the delete");
    let closed = Mutex::new(None);

    crate::usage::delete_usage_data_with(
        &UsageLocks::default(),
        data,
        &telemetry,
        |path: &Path| {
            closed
                .lock()
                .unwrap()
                .get_or_insert_with(|| TcpStream::connect(("127.0.0.1", port)).is_err());
            fs::remove_file(path)
        },
    )
    .unwrap();

    assert_eq!(*closed.lock().unwrap(), Some(true));
}
