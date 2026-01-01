use super::*;
use crate::http::http_client_with_timeouts;

#[test]
fn a_thread_scoped_log_capture_holds_only_its_own_threads_lines() {
    // Two threads log through the one process-wide logger while BOTH captures are open, and
    // each capture holds only its own thread's line. The barriers order the logs so the
    // isolation being proved is thread scope, not timing: the other thread's line lands before
    // this thread logs, and this thread logs before the other capture is read.
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let other = {
        let barrier = std::sync::Arc::clone(&barrier);
        std::thread::spawn(move || {
            let capture = ThreadLogCapture::start();
            log::info!("sink probe: other thread");
            barrier.wait();
            barrier.wait();
            capture.lines()
        })
    };
    let capture = ThreadLogCapture::start();
    barrier.wait();
    log::info!("sink probe: this thread");
    barrier.wait();
    assert_eq!(capture.lines(), vec!["sink probe: this thread"]);
    assert_eq!(other.join().unwrap(), vec!["sink probe: other thread"]);
}

// A local port probe (a bare `GET /`, a TLS ClientHello held open) is neither recorded nor able to
// block the serial accept loop, while a genuine unscripted request is still recorded and answered 404.
// The hello stream's read timeout fails a regression rather than hanging it.
#[tokio::test]
async fn scripted_server_ignores_port_probes_and_still_records_an_unscripted_request() {
    let server = scripted_http_server(vec![("GET /test".into(), json_response(200, &json!({})))]);
    let port: u16 = server.base.rsplit(':').next().unwrap().parse().unwrap();

    let mut bare = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    bare.write_all(b"GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
        .unwrap();
    let mut reply = Vec::new();
    bare.read_to_end(&mut reply).unwrap();
    assert!(String::from_utf8_lossy(&reply).starts_with("HTTP/1.1 404"));

    let mut hello = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
    hello
        .write_all(&[0x16, 0x03, 0x01, 0x00, 0xf1, 0x01])
        .unwrap();

    let client = http_client_with_timeouts(Duration::from_secs(2), Duration::from_secs(2)).unwrap();
    let scripted = client
        .get(format!("{}/test", server.base))
        .send()
        .await
        .expect("a held-open probe does not block the server");
    assert_eq!(scripted.status(), 200);
    let unscripted = client
        .get(format!("{}/unscripted", server.base))
        .send()
        .await
        .unwrap();
    assert_eq!(unscripted.status(), 404);

    hello
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut hello_reply = Vec::new();
    assert_eq!(hello.read_to_end(&mut hello_reply).unwrap(), 0);

    assert_eq!(server.request_lines(), vec!["GET /test", "GET /unscripted"]);
}

// A segment can end on the request line's `\r`, and that prefix is still a request line.
#[test]
fn a_request_line_split_at_its_carriage_return_still_reads_as_text() {
    assert!(request_line_is_text(b"GET /test HTTP/1.1\r"));
    assert!(request_line_is_text(
        b"GET /test HTTP/1.1\r\nHost: x\r\n\r\n"
    ));
    assert!(!request_line_is_text(&[0x16, 0x03, 0x01, 0x00, 0xf1, 0x01]));
}
