use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BarrierEvent {
    Stage(&'static str),
    FileSync(&'static str),
    #[cfg(unix)]
    DirectorySync(&'static str),
}

#[cfg(unix)]
use BarrierEvent::DirectorySync;
use BarrierEvent::{FileSync, Stage};
type BarrierEvents = std::rc::Rc<std::cell::RefCell<Vec<BarrierEvent>>>;

fn observe_barrier(events: BarrierEvents, fail_at: Option<&'static str>) {
    let recorded = events.clone();
    BARRIER_HOOK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |stage| {
            if Some(stage) == fail_at {
                return Err(CredentialIssue::Filesystem);
            }
            recorded.borrow_mut().push(Stage(stage));
            Ok(())
        }));
    });
    let recorded = events.clone();
    FILE_SYNC_HOOK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |file, stage| {
            if Some(stage) == fail_at {
                return Err(CredentialIssue::Filesystem);
            }
            native_file_sync(file)?;
            recorded.borrow_mut().push(FileSync(stage));
            Ok(())
        }));
    });
    #[cfg(unix)]
    DIRECTORY_SYNC_HOOK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move |directory, stage| {
            if Some(stage) == fail_at {
                return Err(CredentialIssue::Filesystem);
            }
            native_directory_sync(directory)?;
            events.borrow_mut().push(DirectorySync(stage));
            Ok(())
        }));
    });
}

fn clear_barrier_observer() {
    BARRIER_HOOK.with(|hook| *hook.borrow_mut() = None);
    FILE_SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
    DIRECTORY_SYNC_HOOK.with(|hook| *hook.borrow_mut() = None);
}

#[test]
#[ignore = "requires the host's native secure store"]
fn native_store_survives_a_process_restart() {
    const TEST: &str = "jira_credentials::tests::native_store_survives_a_process_restart";
    let first = encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-native-a".into(),
    )
    .unwrap();
    let second = encode_record(
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "synthetic-native-b".into(),
    )
    .unwrap();
    if let Ok(phase) = std::env::var("FLOWGAUGE_275_NATIVE_PHASE") {
        let service = std::env::var("FLOWGAUGE_275_NATIVE_ITEM").unwrap();
        let path = std::path::PathBuf::from(std::env::var("FLOWGAUGE_275_NATIVE_BLOCK").unwrap());
        let store = std::sync::Arc::new(NativeCredentialStore::isolated(service));
        let persistence = JiraPersistence {
            store: store.clone(),
            block_path: path.clone(),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: crate::test_support::isolated_test_owner(),
        };
        match phase.as_str() {
            "write" => store.save(&first).expect("native save"),
            "read-first" => {
                assert_eq!(store.load().expect("native load"), Some(first));
                let Ok(Some(Saved::Basic(restored))) = persistence.load_if_unblocked() else {
                    panic!("the saved manual record must load");
                };
                assert_eq!(
                    (
                        restored.site.as_str(),
                        restored.email.as_str(),
                        restored.token.as_str()
                    ),
                    (
                        "first.atlassian.net",
                        "a@example.test",
                        "synthetic-native-a"
                    )
                );
            }
            "block" => {
                drop(establish_restore_block(&path).expect("durable barrier"));
            }
            "read-blocked" => assert!(
                matches!(
                    persistence.load_if_unblocked(),
                    Err(CredentialIssue::IncompleteForget)
                ),
                "restart must report unresolved forgetting"
            ),
            "failed-save" => {
                let failing = JiraPersistence {
                    store: std::sync::Arc::new(FakeStore {
                        item: std::sync::Mutex::new(Some(first)),
                        fail_save: true,
                    }),
                    block_path: path,
                    gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
                    _owner: crate::test_support::isolated_test_owner(),
                };
                assert!(matches!(
                    failing.save_verified(&second, || true),
                    Err(CredentialIssue::Unavailable)
                ));
            }
            "failed-readback" => {
                let failing = JiraPersistence {
                    store: std::sync::Arc::new(ReadbackStore {
                        readback: Err(CredentialIssue::Unavailable),
                    }),
                    block_path: path,
                    gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
                    _owner: crate::test_support::isolated_test_owner(),
                };
                assert!(matches!(
                    failing.save_verified(&second, || true),
                    Err(CredentialIssue::Readback)
                ));
            }
            "save-readback-no-clear" => persistence
                .save_verified(&second, || true)
                .expect("exact native readback"),
            "delete" => {
                persistence.delete_verified(|| true).expect("native delete");
                clear_restore_block(&path, establish_restore_block(&path).unwrap()).unwrap();
            }
            "read-empty" => assert!(
                persistence.load_if_unblocked().unwrap().is_none(),
                "new process must observe deletion"
            ),
            _ => panic!("invalid native phase"),
        }
        return;
    }
    let service = format!(
        "app.flowgauge.desktop.test.{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let root = std::env::temp_dir().join(format!("flowgauge-275-native-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("jira-restore-blocked");
    let executable = std::env::current_exe().unwrap();
    for phase in [
        "write",
        "read-first",
        "block",
        "read-blocked",
        "failed-save",
        "read-blocked",
        "failed-readback",
        "read-blocked",
        "save-readback-no-clear",
        "read-blocked",
        "delete",
        "read-empty",
    ] {
        let output = std::process::Command::new(&executable)
            .args([TEST, "--exact", "--ignored"])
            .env("FLOWGAUGE_275_NATIVE_PHASE", phase)
            .env("FLOWGAUGE_275_NATIVE_ITEM", &service)
            .env("FLOWGAUGE_275_NATIVE_BLOCK", &path)
            .output()
            .expect("launch native test child");
        assert!(
            output.status.success(),
            "native {phase} child failed: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore = "requires a custom Jira build and the host's native secure store"]
fn jira_native_store_isolates_hosted_and_custom_builds() {
    assert_eq!(
        NativeCredentialStore::production().account,
        format!(
            "jira.basic.v1.{}",
            crate::test_support::CUSTOM_JIRA_TEST_SCOPE
        ),
        "set the synthetic custom Jira relay and public client ID on the Cargo invocation"
    );
    let service = format!(
        "app.flowgauge.desktop.test.jira-pairs.{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let hosted = NativeCredentialStore::isolated(service.clone());
    let mut custom = NativeCredentialStore::production();
    custom.service = service;
    let hosted_record = encode_oauth_record(
        "11111111-2222-3333-4444-555555555555".into(),
        "first.atlassian.net".into(),
        "synthetic-hosted-refresh".into(),
    )
    .unwrap();
    let custom_record = encode_oauth_record(
        "22222222-3333-4444-5555-666666666666".into(),
        "second.atlassian.net".into(),
        "synthetic-custom-refresh".into(),
    )
    .unwrap();

    let observations = (|| {
        hosted.save(&hosted_record)?;
        let custom_before_save = custom.load()?;
        custom.save(&custom_record)?;
        let hosted_after_save = hosted.load()?;
        let custom_after_save = custom.load()?;
        custom.delete()?;
        let custom_after_delete = custom.load()?;
        let hosted_after_delete = hosted.load()?;
        Ok::<_, CredentialIssue>((
            custom_before_save,
            hosted_after_save,
            custom_after_save,
            custom_after_delete,
            hosted_after_delete,
        ))
    })();
    // Attempt both cleanups even when a store operation fails.
    let custom_cleanup = custom.delete();
    let hosted_cleanup = hosted.delete();
    custom_cleanup.expect("remove the synthetic custom entry");
    hosted_cleanup.expect("remove the synthetic hosted entry");
    let (
        custom_before_save,
        hosted_after_save,
        custom_after_save,
        custom_after_delete,
        hosted_after_delete,
    ) = observations.expect("exercise the isolated native slots");
    assert_eq!(
        custom_before_save, None,
        "custom must not load the hosted record"
    );
    assert_eq!(hosted_after_save.as_ref(), Some(&hosted_record));
    assert_eq!(custom_after_save, Some(custom_record));
    assert_eq!(custom_after_delete, None);
    assert_eq!(hosted_after_delete, Some(hosted_record));
}

struct FakeStore {
    item: std::sync::Mutex<Option<Vec<u8>>>,
    fail_save: bool,
}

impl CredentialStore for FakeStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(self.item.lock().unwrap().clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        if self.fail_save {
            return Err(CredentialIssue::Unavailable);
        }
        *self.item.lock().unwrap() = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        *self.item.lock().unwrap() = None;
        Ok(())
    }
}

#[test]
fn blocked_load_reports_pending_forget_instead_of_absence() {
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-blocked-load-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("jira-restore-blocked");
    let persistence = JiraPersistence {
        store: std::sync::Arc::new(FakeStore {
            item: std::sync::Mutex::new(None),
            fail_save: false,
        }),
        block_path: path.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: crate::test_support::isolated_test_owner(),
    };
    assert!(persistence.load_if_unblocked().unwrap().is_none());
    drop(establish_restore_block(&path).unwrap());
    assert!(matches!(
        persistence.load_if_unblocked(),
        Err(CredentialIssue::IncompleteForget)
    ));
    std::fs::remove_dir_all(root).unwrap();
}

struct ReadbackStore {
    readback: Result<Option<Vec<u8>>, CredentialIssue>,
}

impl CredentialStore for ReadbackStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        self.readback.clone()
    }
    fn save(&self, _bytes: &[u8]) -> Result<(), CredentialIssue> {
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        Ok(())
    }
}

#[test]
fn failed_or_mismatched_readback_keeps_the_restore_block() {
    let candidate = encode_record(
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "synthetic-b".into(),
    )
    .unwrap();
    let old = encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let wrong_token = encode_record(
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "wrong-token".into(),
    )
    .unwrap();
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-readback-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("jira-restore-blocked");
    for readback in [
        Err(CredentialIssue::Unavailable),
        Ok(None),
        Ok(Some(old)),
        Ok(Some(wrong_token)),
        Ok(Some(b"not-json".to_vec())),
    ] {
        drop(establish_restore_block(&path).unwrap());
        let persistence = JiraPersistence {
            store: std::sync::Arc::new(ReadbackStore { readback }),
            block_path: path.clone(),
            gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
            _owner: crate::test_support::isolated_test_owner(),
        };
        assert!(matches!(
            persistence.save_verified(&candidate, || true),
            Err(CredentialIssue::Readback)
        ));
        assert!(path.is_file(), "a failed readback must leave the block");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn failed_save_blocks_the_previous_identity_across_restart() {
    let old = br#"{"version":1,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a"}"#.to_vec();
    let store = std::sync::Arc::new(FakeStore {
        item: std::sync::Mutex::new(Some(old)),
        fail_save: true,
    });
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-failed-save-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let path = root.join("jira-restore-blocked");
    let persistence = JiraPersistence {
        store: store.clone(),
        block_path: path.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: crate::test_support::isolated_test_owner(),
    };
    drop(establish_restore_block(&path).unwrap());
    let replacement = encode_record(
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "synthetic-b".into(),
    )
    .unwrap();
    assert!(persistence.save_verified(&replacement, || true).is_err());
    let fresh = JiraPersistence {
        store,
        block_path: path,
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: crate::test_support::isolated_test_owner(),
    };
    assert!(
        matches!(
            fresh.load_if_unblocked(),
            Err(CredentialIssue::IncompleteForget)
        ),
        "restart must not restore account A after B failed to save"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn interrupted_replacement_never_restores_the_previous_identity() {
    let old = encode_record(
        "first.atlassian.net".into(),
        "a@example.test".into(),
        "synthetic-a".into(),
    )
    .unwrap();
    let new = encode_record(
        "second.atlassian.net".into(),
        "b@example.test".into(),
        "synthetic-b".into(),
    )
    .unwrap();
    let store = std::sync::Arc::new(FakeStore {
        item: std::sync::Mutex::new(Some(old)),
        fail_save: false,
    });
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-interrupted-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    assert!(
        root.is_dir(),
        "positive fixture requires an app-data parent"
    );
    let path = root.join("jira-restore-blocked");
    let persistence = JiraPersistence {
        store: store.clone(),
        block_path: path.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: crate::test_support::isolated_test_owner(),
    };
    drop(establish_restore_block(&path).unwrap());
    assert!(matches!(
        persistence.save_verified(&new, || false),
        Err(CredentialIssue::Interrupted)
    ));
    let fresh = JiraPersistence {
        store: store.clone(),
        block_path: path.clone(),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: crate::test_support::isolated_test_owner(),
    };
    assert!(
        matches!(
            fresh.load_if_unblocked(),
            Err(CredentialIssue::IncompleteForget)
        ),
        "a stopped replacement may not restore A"
    );
    persistence.save_verified(&new, || true).unwrap();
    let block = establish_restore_block(&path).unwrap();
    clear_restore_block(&path, block).unwrap();
    let Ok(Some(Saved::Basic(restored))) = fresh.load_if_unblocked() else {
        panic!("the saved manual record must load");
    };
    assert_eq!(
        (
            restored.site.as_str(),
            restored.email.as_str(),
            restored.token.as_str()
        ),
        ("second.atlassian.net", "b@example.test", "synthetic-b")
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(windows)]
#[test]
#[ignore = "requires Windows Credential Manager"]
fn native_windows_store_is_local_machine_only() {
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    let service = format!("app.flowgauge.desktop.test.{}", std::process::id());
    let store = NativeCredentialStore::isolated(service);
    let secret = b"synthetic-275-windows-secret";
    store
        .save(secret)
        .expect("save isolated Windows credential");
    let target = store.target();
    let mut pointer: *mut CREDENTIALW = std::ptr::null_mut();
    assert_ne!(
        unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pointer) },
        0
    );
    let credential = unsafe { &*pointer };
    assert_eq!(credential.Persist, CRED_PERSIST_LOCAL_MACHINE);
    assert_eq!(credential.Type, CRED_TYPE_GENERIC);
    assert_eq!(credential.CredentialBlobSize as usize, secret.len());
    assert_eq!(
        unsafe { std::slice::from_raw_parts(credential.CredentialBlob, secret.len()) },
        secret
    );
    unsafe { CredFree(pointer.cast()) };
    store.delete().expect("delete isolated Windows credential");
    assert!(
        store
            .load()
            .expect("read isolated Windows credential after deletion")
            .is_none(),
        "deleted Windows credential must be absent"
    );
}

#[test]
fn native_barrier_bindings_use_required_sync_primitives() {
    let source = include_str!("../jira_credentials.rs")
        .split_once("#[cfg(test)]\nmod tests")
        .expect("production source must precede the tests")
        .0;
    let file_binding = source
        .split_once("fn native_file_sync(file: &File)")
        .expect("native file binding must exist")
        .1
        .split_once("\n}")
        .unwrap()
        .0;
    assert!(file_binding.contains("file.sync_all().map_err(|_| CredentialIssue::Filesystem)"));
    let file_dispatch = source
        .split_once("fn sync_file(file: &File, stage: &'static str)")
        .expect("file sync dispatcher must exist")
        .1
        .split_once("\n}")
        .unwrap()
        .0;
    assert!(file_dispatch.contains("native_file_sync(file)"));
    let directory_binding = source
        .split_once("fn native_directory_sync(directory: &File)")
        .expect("native directory binding must exist")
        .1
        .split_once("\n}")
        .unwrap()
        .0;
    assert!(directory_binding.contains(
        "directory\n        .sync_all()\n        .map_err(|_| CredentialIssue::Filesystem)"
    ));
    assert!(directory_binding.contains("libc::fsync(directory.as_raw_fd())"));
    assert!(directory_binding.contains("!= 0"));
    assert!(directory_binding.contains("return Err(CredentialIssue::Filesystem)"));
    let directory_dispatch = source
        .split_once("fn sync_directory(path: &Path, stage: &'static str)")
        .expect("directory sync dispatcher must exist")
        .1
        .split_once("\n}")
        .unwrap()
        .0;
    assert!(directory_dispatch.contains("native_directory_sync(&directory)"));
    let establish = source
        .split_once("pub(crate) fn establish_restore_block(")
        .expect("restore block constructor must exist")
        .1
        .split_once("pub(crate) fn clear_restore_block(")
        .unwrap()
        .0;
    for (stage, invocation) in [
        ("sync-block", "sync_file("),
        ("sync-block-parent", "sync_directory("),
    ] {
        let before_stage = establish
            .split_once(&format!("\"{stage}\""))
            .expect("required sync stage must occur")
            .0;
        assert!(
            before_stage
                .rsplit(';')
                .next()
                .unwrap()
                .contains(invocation),
            "{stage} must invoke its native sync dispatcher"
        );
    }
}

#[test]
fn restore_block_is_durable_before_any_credential_mutation() {
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-block-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    let path = root.join("nested").join("jira-restore-blocked");
    #[cfg(windows)]
    {
        assert!(
            establish_restore_block(&path).is_err(),
            "Windows must refuse a missing LocalAppData parent"
        );
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    }
    let events = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    observe_barrier(events.clone(), None);
    let block = establish_restore_block(&path).expect("durable block must be established");
    assert!(path.is_file());
    assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
    drop(establish_restore_block(&path).expect("existing block must also synchronize"));
    clear_restore_block(&path, block).expect("clear after verified save");
    clear_barrier_observer();
    #[cfg(target_os = "linux")]
    assert_eq!(
        &*events.borrow(),
        &[
            Stage("create-dir"),
            DirectorySync("sync-new-dir"),
            DirectorySync("sync-parent-dir"),
            Stage("create-dir"),
            DirectorySync("sync-new-dir"),
            DirectorySync("sync-parent-dir"),
            Stage("create-block"),
            FileSync("sync-block"),
            DirectorySync("sync-block-parent"),
            Stage("open-block"),
            FileSync("sync-block"),
            DirectorySync("sync-block-parent"),
            Stage("clear-unlink"),
            DirectorySync("clear-parent-sync"),
        ]
    );
    #[cfg(target_os = "macos")]
    assert_eq!(
        &*events.borrow(),
        &[
            Stage("create-dir"),
            DirectorySync("sync-new-dir"),
            DirectorySync("sync-parent-dir"),
            Stage("create-dir"),
            DirectorySync("sync-new-dir"),
            DirectorySync("sync-parent-dir"),
            Stage("create-block"),
            FileSync("sync-block"),
            DirectorySync("sync-block-parent"),
            FileSync("mac-full-sync-block"),
            Stage("open-block"),
            FileSync("sync-block"),
            DirectorySync("sync-block-parent"),
            FileSync("mac-full-sync-block"),
            Stage("clear-unlink"),
            DirectorySync("clear-parent-sync"),
            FileSync("mac-clear-full-sync"),
        ]
    );
    #[cfg(windows)]
    assert_eq!(
        &*events.borrow(),
        &[
            Stage("create-block"),
            FileSync("sync-block"),
            Stage("open-block"),
            FileSync("sync-block"),
            Stage("clear-unlink")
        ]
    );
    assert!(!path.exists());
    #[cfg(unix)]
    for failing_stage in [
        "create-dir",
        "sync-new-dir",
        "sync-parent-dir",
        "create-block",
        "sync-block",
        "sync-block-parent",
    ] {
        let candidate = root
            .join(format!("cut-{failing_stage}"))
            .join("jira-restore-blocked");
        observe_barrier(
            std::rc::Rc::new(std::cell::RefCell::new(Vec::new())),
            Some(failing_stage),
        );
        assert!(
            establish_restore_block(&candidate).is_err(),
            "{failing_stage} failure must refuse the barrier"
        );
        clear_barrier_observer();
    }
    #[cfg(windows)]
    for failing_stage in ["create-block", "sync-block"] {
        let candidate = root
            .join(format!("cut-{failing_stage}"))
            .join("jira-restore-blocked");
        std::fs::create_dir_all(candidate.parent().unwrap()).unwrap();
        observe_barrier(
            std::rc::Rc::new(std::cell::RefCell::new(Vec::new())),
            Some(failing_stage),
        );
        assert!(
            establish_restore_block(&candidate).is_err(),
            "{failing_stage} failure must refuse the barrier"
        );
        clear_barrier_observer();
    }
    // Each injected cut must prevent the platform's complete barrier flush trace.
    #[cfg(target_os = "linux")]
    let cuts = [
        "create-dir",
        "sync-new-dir",
        "sync-parent-dir",
        "create-block",
        "sync-block",
        "sync-block-parent",
    ];
    #[cfg(target_os = "macos")]
    let cuts = [
        "create-dir",
        "sync-new-dir",
        "sync-parent-dir",
        "create-block",
        "sync-block",
        "sync-block-parent",
        "mac-full-sync-block",
    ];
    #[cfg(windows)]
    let cuts = ["create-block", "sync-block"];
    for cut in cuts.iter().copied().map(Some).chain(std::iter::once(None)) {
        let label = cut.unwrap_or("complete");
        let candidate = root
            .join(format!("model-{label}"))
            .join("jira-restore-blocked");
        #[cfg(windows)]
        std::fs::create_dir_all(candidate.parent().unwrap()).unwrap();
        let trace = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        observe_barrier(trace.clone(), cut);
        let barrier = establish_restore_block(&candidate);
        clear_barrier_observer();
        assert_eq!(barrier.is_ok(), cut.is_none());
        let calls = trace.borrow();
        #[cfg(target_os = "linux")]
        let durable = calls
            .iter()
            .filter(|event| **event == DirectorySync("sync-new-dir"))
            .count()
            == 1
            && calls
                .iter()
                .filter(|event| **event == DirectorySync("sync-parent-dir"))
                .count()
                == 1
            && calls.contains(&FileSync("sync-block"))
            && calls.contains(&DirectorySync("sync-block-parent"));
        #[cfg(target_os = "macos")]
        let durable = calls
            .iter()
            .filter(|event| **event == DirectorySync("sync-new-dir"))
            .count()
            == 1
            && calls
                .iter()
                .filter(|event| **event == DirectorySync("sync-parent-dir"))
                .count()
                == 1
            && calls.contains(&FileSync("sync-block"))
            && calls.contains(&DirectorySync("sync-block-parent"))
            && calls.contains(&FileSync("mac-full-sync-block"));
        #[cfg(windows)]
        let durable = calls.contains(&FileSync("sync-block"));
        assert_eq!(
            durable,
            cut.is_none(),
            "{label} must not be a completed durable barrier"
        );
    }
    let interrupted_clear = root.join("interrupted-clear").join("jira-restore-blocked");
    #[cfg(windows)]
    std::fs::create_dir_all(interrupted_clear.parent().unwrap()).unwrap();
    let block = establish_restore_block(&interrupted_clear).unwrap();
    observe_barrier(
        std::rc::Rc::new(std::cell::RefCell::new(Vec::new())),
        Some("clear-unlink"),
    );
    assert!(clear_restore_block(&interrupted_clear, block).is_err());
    clear_barrier_observer();
    observe_barrier(
        std::rc::Rc::new(std::cell::RefCell::new(Vec::new())),
        Some("sync-block"),
    );
    assert!(
        establish_restore_block(&interrupted_clear).is_err(),
        "a failed recovery sync must not be described as a durable block"
    );
    clear_barrier_observer();
    drop(
        establish_restore_block(&interrupted_clear)
            .expect("interrupted unlink needs a new durable block"),
    );
    assert!(interrupted_clear.is_file());
    #[cfg(target_os = "macos")]
    {
        let candidate = root.join("full-sync-failure").join("jira-restore-blocked");
        observe_barrier(
            std::rc::Rc::new(std::cell::RefCell::new(Vec::new())),
            Some("mac-full-sync-block"),
        );
        assert!(establish_restore_block(&candidate).is_err());
        clear_barrier_observer();
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn restore_block_under_a_file_parent_is_a_filesystem_issue() {
    let root = std::env::temp_dir().join(format!(
        "flowgauge-275-block-presence-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(&root).unwrap();
    let present = root.join("jira-restore-blocked");
    std::fs::write(&present, []).unwrap();
    assert!(matches!(restore_block_present(&present), Ok(true)));
    for absent in [
        root.join("absent"),
        root.join("missing").join("jira-restore-blocked"),
    ] {
        assert!(
            matches!(restore_block_present(&absent), Ok(false)),
            "{absent:?} is genuinely absent"
        );
    }
    for under_file in [
        present.join("jira-restore-blocked"),
        present.join("nested").join("jira-restore-blocked"),
    ] {
        assert!(
            matches!(
                restore_block_present(&under_file),
                Err(CredentialIssue::Filesystem)
            ),
            "{under_file:?} sits under a regular file"
        );
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn invalid_saved_records_never_escape_the_credential_boundary() {
    let valid = br#"{"version":1,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a"}"#;
    let Ok(Saved::Basic(record)) = decode_saved(valid) else {
        panic!("valid synthetic record must be readable");
    };
    assert_eq!(record.site, "first.atlassian.net");
    let valid_oauth = br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","refresh":"synthetic-refresh"}"#;
    assert!(
        matches!(decode_saved(valid_oauth), Ok(Saved::OAuth(_))),
        "valid synthetic OAuth record must be readable"
    );
    for bad in [
        &b"\xff"[..],
        &b"{"[..],
        &b"[]"[..],
        &br#"{"version":2,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"site":"attacker.example","email":"a@example.test","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net","email":"","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a","extra":1}"#[..],
        &br#"{"version":"1","site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net","email":"a:b@example.test","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net","email":"a@example.test","token":""}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net","email":"a\n@example.test","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net","email":"a@example.test","token":"synthetic\u0000a"}"#[..],
        &br#"{"version":1,"site":"first.atlassian.net.evil.test","email":"a@example.test","token":"synthetic-a"}"#[..],
        &br#"{"version":1,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","refresh":"synthetic-refresh"}"#[..],
        &br#"{"version":2,"cloudid":"../x","site":"first.atlassian.net","refresh":"synthetic-refresh"}"#[..],
        &br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"attacker.example","refresh":"synthetic-refresh"}"#[..],
        &br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","refresh":""}"#[..],
        &br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","refresh":"synthetic\u0000refresh"}"#[..],
        &br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","refresh":"synthetic-refresh","extra":1}"#[..],
        &br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","email":"a@example.test","token":"synthetic-a","refresh":"synthetic-refresh"}"#[..],
    ] {
        assert!(
            matches!(decode_saved(bad), Err(CredentialIssue::Corrupt)),
            "corrupt record was accepted"
        );
    }
    let oversized = format!("{{\"version\":1,\"site\":\"first.atlassian.net\",\"email\":\"a@example.test\",\"token\":\"{}\"}}", "x".repeat(MAX_SECRET_BYTES));
    assert!(oversized.len() > MAX_SECRET_BYTES);
    assert!(matches!(
        decode_saved(oversized.as_bytes()),
        Err(CredentialIssue::TooLarge)
    ));
    let oversized_oauth = format!("{{\"version\":2,\"cloudid\":\"11111111-2222-3333-4444-555555555555\",\"site\":\"first.atlassian.net\",\"refresh\":\"{}\"}}", "x".repeat(MAX_SECRET_BYTES));
    assert!(matches!(
        decode_saved(oversized_oauth.as_bytes()),
        Err(CredentialIssue::TooLarge)
    ));
}

#[test]
fn oauth_record_round_trips_beside_the_basic_record() {
    let oauth = br#"{"version":2,"cloudid":"11111111-2222-3333-4444-555555555555","site":"first.atlassian.net","refresh":"synthetic-refresh"}"#;
    let encoded = encode_oauth_record(
        "11111111-2222-3333-4444-555555555555".into(),
        "first.atlassian.net".into(),
        "synthetic-refresh".into(),
    )
    .expect("valid OAuth record must encode");
    assert_eq!(encoded, oauth);
    let persistence = JiraPersistence {
        store: std::sync::Arc::new(FakeStore {
            item: std::sync::Mutex::new(None),
            fail_save: false,
        }),
        block_path: std::env::temp_dir()
            .join(format!("flowgauge-1515-round-trip-{}", std::process::id()))
            .join("jira-restore-blocked"),
        gate: std::sync::Arc::new(tokio::sync::Mutex::new(())),
        _owner: crate::test_support::isolated_test_owner(),
    };
    persistence.save_verified(oauth, || true).unwrap();
    let Ok(Some(Saved::OAuth(restored))) = persistence.load_if_unblocked() else {
        panic!("a saved OAuth record must load as an OAuth record");
    };
    assert_eq!(
        (
            restored.version,
            restored.cloudid.as_str(),
            restored.site.as_str(),
            restored.refresh.as_str()
        ),
        (
            2,
            "11111111-2222-3333-4444-555555555555",
            "first.atlassian.net",
            "synthetic-refresh"
        )
    );
    let basic = br#"{"version":1,"site":"second.atlassian.net","email":"b@example.test","token":"synthetic-b"}"#;
    persistence.save_verified(basic, || true).unwrap();
    let Ok(Some(Saved::Basic(restored))) = persistence.load_if_unblocked() else {
        panic!("a saved manual record must still load as a manual record");
    };
    assert_eq!(
        (
            restored.version,
            restored.site.as_str(),
            restored.email.as_str(),
            restored.token.as_str()
        ),
        (1, "second.atlassian.net", "b@example.test", "synthetic-b")
    );
    assert!(matches!(
        encode_oauth_record(
            "../x".into(),
            "first.atlassian.net".into(),
            "synthetic-refresh".into()
        ),
        Err(CredentialIssue::Corrupt)
    ));
    assert!(matches!(
        encode_oauth_record(
            "11111111-2222-3333-4444-555555555555".into(),
            "first.atlassian.net".into(),
            "x".repeat(MAX_SECRET_BYTES)
        ),
        Err(CredentialIssue::TooLarge)
    ));
}

#[test]
fn jira_credential_slot_is_scoped_to_the_build_pair() {
    let scope = crate::test_support::expected_jira_build().credential_scope;
    let expected_account = if scope.is_empty() {
        "jira.basic.v1".into()
    } else {
        format!("jira.basic.v1.{scope}")
    };

    assert_eq!(
        NativeCredentialStore::production().account,
        expected_account
    );
}

#[test]
fn each_entry_has_its_own_name_and_jira_keeps_its_own() {
    assert_eq!(
        target_name("jira.basic.v1", "app.flowgauge.desktop"),
        "jira.basic.v1.app.flowgauge.desktop"
    );
    assert_eq!(
        target_name("github.user.v1", "app.flowgauge.desktop"),
        "github.user.v1.app.flowgauge.desktop"
    );
    let jira = NativeCredentialStore::production();
    let github = NativeCredentialStore::github();
    assert_ne!(jira.account, github.account);
    assert_eq!(github.account, "github.user.v1");
    assert_eq!(jira.service, github.service);
}
