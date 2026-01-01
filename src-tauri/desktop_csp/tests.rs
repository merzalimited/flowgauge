use std::fs;
use std::path::Path;

#[test]
fn staged_index_adds_only_local_ipc() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let source_path = if cfg!(debug_assertions) {
        "../index.html"
    } else {
        "../dist/index.html"
    };
    let source = fs::read_to_string(root.join(source_path)).expect("read selected index input");
    let staged = fs::read_to_string(root.join("frontend/index.html")).expect("read staged index");
    let addition = " ipc: http://ipc.localhost";
    assert_eq!(source.matches(addition).count(), 0);
    assert_eq!(staged.matches(addition).count(), 1);
    assert_eq!(
        staged
            .matches("; connect-src 'self' ipc: http://ipc.localhost ")
            .count(),
        1
    );
    assert_eq!(staged.replacen(addition, "", 1), source);
}

#[test]
fn rejects_unexpected_policy_input() {
    for source in [
        b"no connect-src marker".as_slice(),
        b"; connect-src 'self' ; connect-src 'self' ".as_slice(),
        b"; connect-src 'self' \xff".as_slice(),
    ] {
        let error = super::desktop_index_bytes(source).expect_err("reject corrupt index input");
        assert!(!error.trim().is_empty());
    }
}
