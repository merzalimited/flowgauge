use super::*;

#[test]
fn event_line_formats_op_and_optional_detail() {
    assert_eq!(event_line("connect", "ok"), "connect: ok");
    assert_eq!(
        event_line("fetch failed", "auth-failed"),
        "fetch failed: auth-failed"
    );
    // Empty detail → bare op (no trailing colon), so a detail-less event reads clean.
    assert_eq!(event_line("cancel requested", ""), "cancel requested");
}

#[test]
fn result_detail_is_ok_or_the_error_kind_never_the_payload() {
    // The Ok payload (here a token-shaped secret) must NEVER reach the log detail — only "ok".
    let ok: Result<String, String> = Ok("super-secret-token-value".to_string());
    assert_eq!(result_detail(&ok), "ok");
    assert!(
        !result_detail(&ok).contains("secret"),
        "the Ok payload must not leak into the log"
    );
    // An error surfaces its (already endpoint-label-only) kind for diagnosis.
    let err: Result<String, String> = Err("auth-failed".to_string());
    assert_eq!(result_detail(&err), "auth-failed");
}

#[test]
fn tail_str_returns_recent_slice_on_a_char_boundary() {
    // Shorter than the cap → returned whole.
    assert_eq!(tail_str("short", 64), "short");
    // Longer → the LAST `cap` bytes (most-recent log tail).
    assert_eq!(tail_str("abcdefgh", 3), "fgh");
    // A multi-byte char straddling the cut point is never split into invalid UTF-8: the start
    // advances to the next boundary (here dropping the 2-byte 'é' rather than slicing it).
    let s = "aéb"; // bytes: 'a'(1) + 'é'(2) + 'b'(1) = 4 bytes
    let out = tail_str(s, 2); // cut would land mid-'é'; advance to keep only "b"
    assert_eq!(out, "b");
    assert!(std::str::from_utf8(out.as_bytes()).is_ok());
}

// The wire object of each failure, as a literal. The match has no wildcard arm, so a new variant
// cannot compile until it has its row.
fn expected(failure: &DiagnosticsFailure) -> serde_json::Value {
    use DiagnosticsFailure as F;
    match failure {
        F::NoLogDir => serde_json::json!({ "kind": "no-log-dir" }),
        F::NoLog => serde_json::json!({ "kind": "no-log" }),
    }
}

// Every kind the page decodes is pinned: each failure is checked against its row.
#[test]
fn diagnostics_failure_kinds_serialise_as_named_kinds() {
    use DiagnosticsFailure as F;
    for failure in &[F::NoLogDir, F::NoLog] {
        assert_eq!(
            serde_json::to_value(failure).unwrap(),
            expected(failure),
            "wire object of {failure:?}"
        );
    }
}

// A folder with no log names NoLog; one with a log returns its text, whole when under the tail cap.
#[test]
fn the_log_read_names_a_missing_log_and_returns_the_tail_of_a_present_one() {
    let dir = crate::test_support::TempDir::new("diagnostics");
    assert_eq!(read_log_tail(&dir.0), Err(DiagnosticsFailure::NoLog));
    let text = "connect: ok\nfetch failed: auth-failed\n";
    std::fs::write(dir.0.join(format!("{LOG_FILE_NAME}.log")), text).unwrap();
    assert_eq!(read_log_tail(&dir.0), Ok(text.to_string()));
}
