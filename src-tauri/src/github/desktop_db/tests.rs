use super::*;
use crate::github::sign_in::disconnect_impl;
use crate::github::test_support::{
    cache_row, ci_cache_body, connected_session, desktop_db_in, other_entry, seed_cache_rows,
    usage_list_body, usage_list_entry, usage_list_pull_requests, LOGIN, SAVED_FULL_READ_MS,
};
use crate::github::usage::UsagePullRequestRead;
use crate::github::{
    cache, usage_list, usage_saved_impl, CiEvidence, CiPermissions, GithubRepositoryChoice,
};
use crate::test_support::TempDir;
use rusqlite::Connection;
use serde_json::{json, Value};

// The names an earlier version saved the caches under, not the constants the code uses.
const LEGACY_CI: &str = "github-ci-cache.json";
const LEGACY_LIST: &str = "github-usage-pull-request-list.json";

fn ci_json(login: &str) -> Value {
    ci_cache_body(login, &[], json!({ "PR_81": other_entry() }))
}

fn list_json(login: &str) -> Value {
    usage_list_body(login, json!({ "R_USAGE": usage_list_entry() }))
}

fn bytes(body: &Value) -> Vec<u8> {
    serde_json::to_vec(body).unwrap()
}

fn user_version(path: &Path) -> i64 {
    Connection::open(path)
        .unwrap()
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap()
}

// What the lookup of octocat/usage-demo answers the page signed in as LOGIN.
fn looked_up(path: &Path) -> Value {
    let saved = usage_saved_impl(&connected_session(), Some(path), "octocat/usage-demo")
        .expect("the lookup answers");
    serde_json::to_value(saved).unwrap()
}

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

// Mutations: import whenever a legacy file exists; read one legacy file from the wrong name.
#[test]
fn valid_legacy_files_are_imported_once() {
    let tmp = TempDir::new("desktop-db-import");
    let path = desktop_db_in(&tmp);
    let legacy = [
        ("ci", LEGACY_CI, bytes(&ci_json(LOGIN))),
        ("usage_list", LEGACY_LIST, bytes(&list_json(LOGIN))),
    ];
    for (_, file, saved) in &legacy {
        fs::write(tmp.0.join(file), saved).unwrap();
    }

    assert!(open(&path).is_ok(), "the first open");
    for (name, file, saved) in &legacy {
        assert!(
            cache_row(&path, name).as_ref() == Some(saved),
            "the {name} row holds {file}"
        );
        assert!(
            fs::read(tmp.0.join(file)).unwrap() == *saved,
            "{file} stays as it was"
        );
    }

    fs::write(tmp.0.join(LEGACY_CI), bytes(&ci_json("hubot"))).unwrap();
    fs::write(tmp.0.join(LEGACY_LIST), bytes(&list_json("hubot"))).unwrap();
    assert!(open(&path).is_ok(), "the second open");
    for (name, file, saved) in &legacy {
        assert!(
            cache_row(&path, name).as_ref() == Some(saved),
            "a later {file} is not imported"
        );
    }
}

// Case (a) is red until an import exists. Cases (b) and (c) assert that nothing is imported, so
// their mutations are their proof. Mutations: (a) import only from `start_saved_data`; (b) set the
// version only when something was imported; (c) connect through `open` in `clear_all`, and leave
// version 0 in `clear_all`.
#[test]
fn a_locked_first_open_imports_later_and_a_closed_import_stays_closed() {
    // (a) The import waits for the first open that gets the database.
    let tmp = TempDir::new("desktop-db-import-locked");
    let path = desktop_db_in(&tmp);
    fs::write(tmp.0.join(LEGACY_LIST), bytes(&list_json(LOGIN))).unwrap();
    let holder = Connection::open(&path).unwrap();
    holder.execute_batch("BEGIN EXCLUSIVE").unwrap();
    assert!(
        matches!(open(&path), Err(SavedIssue::Busy)),
        "another program holds the version 0 database"
    );
    drop(holder);
    assert_eq!(
        looked_up(&path)["read"]["pullRequests"],
        usage_list_pull_requests(),
        "the lookup after the release imports the list"
    );
    assert_eq!(user_version(&path), 1);

    // (b) Skipping a bad file closes the import, and Disconnect says the file is still there.
    let tmp = TempDir::new("desktop-db-import-skipped");
    let path = desktop_db_in(&tmp);
    let blocked = tmp.0.join(LEGACY_LIST);
    fs::create_dir(&blocked).unwrap();
    fs::write(blocked.join("kept"), "x").unwrap();
    assert!(open(&path).is_ok(), "a bad legacy file fails no open");
    assert_eq!(user_version(&path), 1, "the skip closes the import");
    assert_eq!(
        disconnect_impl(&connected_session(), Some(&tmp.0)),
        ["usage_list"]
    );
    fs::remove_dir_all(&blocked).unwrap();
    fs::write(&blocked, bytes(&list_json(LOGIN))).unwrap();
    assert!(open(&path).is_ok());
    assert!(
        cache_row(&path, "usage_list").is_none(),
        "a valid file put there later is not imported"
    );

    // (c) Disconnect's clear closes the import without reading the file. The long title takes pages
    // of its own, which an import then deleted would leave on the free list.
    let tmp = TempDir::new("desktop-db-import-cleared");
    let path = desktop_db_in(&tmp);
    let mut entry = usage_list_entry();
    entry["pull_requests"][0]["title"] = json!("x".repeat(20_000));
    let list = usage_list_body(LOGIN, json!({ "R_USAGE": entry }));
    fs::write(tmp.0.join(LEGACY_LIST), bytes(&list)).unwrap();
    assert!(clear_all(&path).is_ok());
    assert!(tmp.0.join(LEGACY_LIST).exists(), "the file is still there");
    assert_eq!(user_version(&path), 1, "the clear closes the import");
    assert!(cache_row(&path, "usage_list").is_none());
    let free_pages: i64 = Connection::open(&path)
        .unwrap()
        .pragma_query_value(None, "freelist_count", |row| row.get(0))
        .unwrap();
    assert_eq!(free_pages, 0, "the list never reached the database");
    assert_eq!(looked_up(&path), Value::Null, "the next lookup finds none");
}

// Mutations: return early on the first bad file; in each `payload_login` in turn, decode without the
// validation.
#[test]
fn a_bad_legacy_file_is_skipped_and_the_other_is_imported() {
    let save_ci = |path: &Path| {
        let permissions = CiPermissions::Read {
            checks_missing: vec![],
            actions_missing: vec![],
            statuses_missing: vec![],
        };
        let mut verdicts = cache::CiCache::new(cache::ci_fingerprint(LOGIN, &permissions).unwrap());
        let verdict = CiEvidence::Counted {
            failed_heads: 1,
            green: true,
        };
        verdicts.settle(
            "PR_73",
            "2026-08-10T15:40:00Z",
            &verdict,
            SAVED_FULL_READ_MS,
        );
        cache::write_ci_cache(path, verdicts).is_ok()
    };
    let save_list = |path: &Path| {
        let read = UsagePullRequestRead {
            repository: GithubRepositoryChoice {
                installation_id: 101,
                id: "R_USAGE".into(),
                name_with_owner: "octocat/usage-demo".into(),
                is_private: false,
                is_archived: false,
                has_issues: false,
            },
            default_branch: None,
            read_at: "2026-09-13T09:00:00Z".into(),
            pull_requests: vec![],
        };
        matches!(
            usage_list::write_usage_list(path, LOGIN, &read, None, SAVED_FULL_READ_MS),
            Ok(true)
        )
    };
    let save = |name: &str, path: &Path| match name {
        "ci" => save_ci(path),
        _ => save_list(path),
    };

    // Each decodes as its cache's payload and is refused only by the validation after that.
    let mut invalid_ci = ci_json(LOGIN);
    invalid_ci["entries"]["PR_81"]["ci"]["failed_heads"] = json!(10_001);
    let mut invalid_list = list_json(LOGIN);
    invalid_list["version"] = json!(2);

    let ci = ("ci", LEGACY_CI, bytes(&ci_json(LOGIN)));
    let list = ("usage_list", LEGACY_LIST, bytes(&list_json(LOGIN)));
    for (bad, good, invalid, limit) in [
        (&ci, &list, bytes(&invalid_ci), 8 * 1024 * 1024),
        (&list, &ci, bytes(&invalid_list), 32 * 1024 * 1024),
    ] {
        let (bad_name, bad_file, valid) = bad;
        let (good_name, good_file, good_bytes) = good;
        // Valid but for its length, one byte past the limit.
        let mut oversized = valid.clone();
        oversized.resize(limit + 1, b' ');
        for (form, content) in [
            ("missing", None),
            ("truncated", Some(&valid[..valid.len() - 1])),
            ("oversized", Some(&oversized[..])),
            ("a directory", None),
            ("invalid", Some(&invalid[..])),
        ] {
            let tmp = TempDir::new("desktop-db-import-bad");
            let path = desktop_db_in(&tmp);
            fs::write(tmp.0.join(good_file), good_bytes).unwrap();
            if form == "a directory" {
                fs::create_dir(tmp.0.join(bad_file)).unwrap();
            }
            if let Some(content) = content {
                fs::write(tmp.0.join(bad_file), content).unwrap();
            }

            assert!(open(&path).is_ok(), "{bad_file} {form}: the open succeeds");
            assert!(
                cache_row(&path, good_name).as_ref() == Some(good_bytes),
                "{bad_file} {form}: {good_file} is imported"
            );
            assert!(
                cache_row(&path, bad_name).is_none(),
                "{bad_file} {form}: it leaves no row"
            );
            assert!(save(bad_name, &path), "{bad_file} {form}: a save works");
            assert!(
                cache_row(&path, bad_name).is_some(),
                "{bad_file} {form}: the save is kept"
            );
        }
    }
}
