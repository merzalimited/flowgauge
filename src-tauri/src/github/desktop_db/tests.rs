use super::*;
use crate::github::test_support::{desktop_db_in, seed_cache_rows};
use crate::test_support::TempDir;
use rusqlite::Connection;

// An in-memory database answers a WAL request with `memory`. Mutations: ignore the pragma's answer;
// drop the length gate.
#[test]
fn no_wal_and_an_oversized_payload_are_refused() {
    let in_memory = Connection::open_in_memory().unwrap();
    assert!(matches!(
        require_wal(&in_memory),
        Err(SavedIssue::Unreadable)
    ));

    let tmp = TempDir::new("desktop-db-oversized");
    let path = desktop_db_in(&tmp);
    seed_cache_rows(&path, &[("ci", b"0123456789")]);
    assert!(
        matches!(load(&path, "ci", 10), Ok(Some(payload)) if payload == b"0123456789"),
        "a payload of exactly the limit is returned"
    );
    seed_cache_rows(&path, &[("ci", b"0123456789x")]);
    assert!(
        matches!(load(&path, "ci", 10), Err(SavedIssue::Corrupt)),
        "one byte more is refused"
    );
}
