use super::*;
use crate::jira_credentials::{CredentialIssue, CredentialStore, JiraPersistence};
use crate::test_support::isolated_test_owner;
use std::io::{BufRead, Write};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;

struct FakeWindow {
    events: Arc<std::sync::Mutex<Vec<&'static str>>>,
    fail_focus: bool,
}

impl ActivationWindow for FakeWindow {
    fn show(&self) -> Result<(), ()> {
        self.events.lock().unwrap().push("show");
        Ok(())
    }
    fn unminimize(&self) -> Result<(), ()> {
        self.events.lock().unwrap().push("unminimize");
        Ok(())
    }
    fn focus(&self) -> Result<(), ()> {
        self.events.lock().unwrap().push("focus");
        if self.fail_focus {
            Err(())
        } else {
            Ok(())
        }
    }
    fn attention(&self) {
        self.events.lock().unwrap().push("attention");
    }
}

struct PausedStore {
    entered: mpsc::Sender<()>,
    release: std::sync::Mutex<mpsc::Receiver<()>>,
    item: std::sync::Mutex<Option<Vec<u8>>>,
}

impl CredentialStore for PausedStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(self.item.lock().unwrap().clone())
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        self.entered.send(()).unwrap();
        self.release.lock().unwrap().recv().unwrap();
        *self.item.lock().unwrap() = Some(bytes.to_vec());
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        *self.item.lock().unwrap() = None;
        Ok(())
    }
}

struct SavedStore;

impl CredentialStore for SavedStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        Ok(Some(b"synthetic-saved-item".to_vec()))
    }
    fn save(&self, _: &[u8]) -> Result<(), CredentialIssue> {
        Ok(())
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        Ok(())
    }
}

struct FileStore {
    path: PathBuf,
    pause: Option<(mpsc::Sender<()>, std::sync::Mutex<mpsc::Receiver<()>>)>,
}

impl CredentialStore for FileStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        match std::fs::read(&self.path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(_) => Err(CredentialIssue::Unavailable),
        }
    }
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        if let Some((entered, release)) = &self.pause {
            entered.send(()).unwrap();
            release.lock().unwrap().recv().unwrap();
        }
        std::fs::write(&self.path, bytes).map_err(|_| CredentialIssue::Unavailable)
    }
    fn delete(&self) -> Result<(), CredentialIssue> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(CredentialIssue::Unavailable),
        }
    }
}

fn isolated_lock_root() -> PathBuf {
    let mut nonce = [0_u8; 8];
    getrandom::getrandom(&mut nonce).unwrap();
    let root = std::env::temp_dir().join(format!(
        "flowgauge-instance-{:x}",
        u64::from_le_bytes(nonce)
    ));
    std::fs::create_dir(&root).unwrap();
    root
}

#[test]
fn profile_namespace_ignores_process_data_overrides() {
    const TEST: &str = "desktop_instance::tests::profile_namespace_ignores_process_data_overrides";
    if std::env::var("FLOWGAUGE_INSTANCE_TEST").as_deref() == Ok("paths") {
        let app = tauri::test::mock_app();
        let paths = production_paths(app.handle()).expect("OS account paths");
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStringExt;
            use windows_sys::Win32::System::Com::CoTaskMemFree;
            use windows_sys::Win32::UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath};
            let mut raw = std::ptr::null_mut();
            assert_eq!(
                unsafe {
                    SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, std::ptr::null_mut(), &mut raw)
                },
                0
            );
            assert!(!raw.is_null());
            let mut len = 0;
            while unsafe { *raw.add(len) } != 0 {
                len += 1;
            }
            let expected = PathBuf::from(std::ffi::OsString::from_wide(unsafe {
                std::slice::from_raw_parts(raw, len)
            }));
            unsafe { CoTaskMemFree(raw.cast()) };
            assert_eq!(
                paths.lock,
                expected.join("app.flowgauge.desktop.instance.lock")
            );
            assert_eq!(
                paths.restore_block,
                expected.join("app.flowgauge.desktop-jira-restore-blocked")
            );
            assert_eq!(
                paths.github_restore_block,
                expected.join("app.flowgauge.desktop-github-restore-blocked")
            );
        }
        println!(
            "INSTANCE_PATHS {} | {} | {}",
            paths.lock.display(),
            paths.restore_block.display(),
            paths.github_restore_block.display()
        );
        return;
    }
    let executable = std::env::current_exe().expect("test executable");
    let run = |override_value: &str| {
        let output = Command::new(&executable)
            .args(["--exact", TEST, "--nocapture"])
            .env("FLOWGAUGE_INSTANCE_TEST", "paths")
            .env("HOME", override_value)
            .env("XDG_DATA_HOME", override_value)
            .env("LOCALAPPDATA", override_value)
            .current_dir(override_value)
            .output()
            .expect("child path query");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .find_map(|line| line.strip_prefix("INSTANCE_PATHS "))
            .expect("child path output")
            .to_string()
    };
    let first = run(std::env::temp_dir().to_str().unwrap());
    let second = run(env!("CARGO_MANIFEST_DIR"));
    assert_eq!(first, second);
    assert!(!first.contains(env!("CARGO_MANIFEST_DIR")));
}

#[test]
fn isolated_test_owner_releases_before_fixture_cleanup() {
    let owner = isolated_test_owner();
    let path = owner.test_cleanup.as_ref().unwrap().clone();
    assert!(path.exists());
    assert!(matches!(acquire_owner(&path), Err(InstanceIssue::Busy)));
    drop(owner);
    assert!(!path.exists());
    let source = include_str!("../desktop_instance.rs");
    let cleanup = source
        .split_once("impl Drop for InstanceOwner")
        .unwrap()
        .1
        .split_once("pub(crate) fn acquire_owner")
        .unwrap()
        .0;
    assert!(
        cleanup.find("self._file.take()").unwrap() < cleanup.find("remove_file(path)").unwrap()
    );
}

#[test]
fn competing_process_cannot_mutate_saved_connection() {
    const TEST: &str = "desktop_instance::tests::competing_process_cannot_mutate_saved_connection";
    if let Ok(root) = std::env::var("FLOWGAUGE_INSTANCE_ROOT") {
        let root = PathBuf::from(root);
        let phase = std::env::var("FLOWGAUGE_INSTANCE_TEST").unwrap();
        let result = with_owned_session(
            Ok(InstancePaths {
                lock: root.join("owner.lock"),
                restore_block: root.join("jira-restore-blocked"),
                github_restore_block: root.join("github-restore-blocked"),
            }),
            |owner, block_path, _| {
                if phase == "contend" {
                    std::fs::write(root.join("contender-action"), b"unsafe contender mutation")
                        .unwrap();
                } else {
                    let persistence = JiraPersistence {
                        store: Arc::new(FileStore {
                            path: root.join("saved-item"),
                            pause: None,
                        }),
                        block_path,
                        gate: Arc::new(tokio::sync::Mutex::new(())),
                        _owner: owner,
                    };
                    assert!(persistence.load_if_unblocked().unwrap().is_none());
                }
            },
        );
        if phase == "contend" {
            assert!(matches!(result, Err(InstanceIssue::Busy)));
            assert!(!root.join("contender-action").exists());
        } else {
            assert!(result.is_ok(), "next process owns the lock");
            assert!(!root.join("saved-item").exists());
        }
        return;
    }
    let root = isolated_lock_root();
    let lock = root.join("owner.lock");
    let owner = acquire_owner(&lock).expect("first process owns the lock");
    let first = crate::jira_credentials::encode_record(
        "first.atlassian.net".into(),
        "first@example.test".into(),
        "synthetic-first".into(),
    )
    .unwrap();
    let second = crate::jira_credentials::encode_record(
        "second.atlassian.net".into(),
        "second@example.test".into(),
        "synthetic-second".into(),
    )
    .unwrap();
    std::fs::write(root.join("saved-item"), &first).unwrap();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let store = Arc::new(FileStore {
        path: root.join("saved-item"),
        pause: Some((entered_tx, std::sync::Mutex::new(release_rx))),
    });
    let persistence = Arc::new(JiraPersistence {
        store: store.clone(),
        block_path: root.join("jira-restore-blocked"),
        gate: Arc::new(tokio::sync::Mutex::new(())),
        _owner: owner.clone(),
    });
    let current = Arc::new(AtomicBool::new(true));
    let worker_current = current.clone();
    let worker = std::thread::spawn(move || {
        persistence.save_verified(&second, || worker_current.load(Ordering::SeqCst))
    });
    entered_rx.recv().unwrap();
    let child = |phase: &str| {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env("FLOWGAUGE_INSTANCE_ROOT", &root)
            .env("FLOWGAUGE_INSTANCE_TEST", phase)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };
    child("contend");
    assert_eq!(std::fs::read(root.join("saved-item")).unwrap(), first);
    current.store(false, Ordering::SeqCst);
    let block =
        crate::jira_credentials::establish_restore_block(&root.join("jira-restore-blocked"))
            .unwrap();
    release_tx.send(()).unwrap();
    assert!(matches!(
        worker.join().unwrap(),
        Err(CredentialIssue::Interrupted)
    ));
    store.delete().unwrap();
    crate::jira_credentials::clear_restore_block(&root.join("jira-restore-blocked"), block)
        .unwrap();
    drop(owner);
    child("restore");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn owner_handle_outlives_window_and_async_waiter() {
    const TEST: &str = "desktop_instance::tests::owner_handle_outlives_window_and_async_waiter";
    if let Ok(root) = std::env::var("FLOWGAUGE_INSTANCE_ROOT") {
        let root = PathBuf::from(root);
        let result = acquire_owner(&root.join("owner.lock"));
        match std::env::var("FLOWGAUGE_INSTANCE_TEST").unwrap().as_str() {
            "busy" => assert!(matches!(result, Err(InstanceIssue::Busy))),
            "free" => {
                let owner = result.expect("lock released after worker or process exit");
                let persistence = JiraPersistence {
                    store: Arc::new(SavedStore),
                    block_path: root.join("jira-restore-blocked"),
                    gate: Arc::new(tokio::sync::Mutex::new(())),
                    _owner: owner,
                };
                assert!(matches!(
                    persistence.load_if_unblocked(),
                    Err(CredentialIssue::IncompleteForget)
                ));
            }
            "hold" => {
                let _owner = result.expect("child owns lock");
                println!("INSTANCE_OWNER_READY");
                std::io::stdout().flush().unwrap();
                let mut line = String::new();
                std::io::stdin().read_line(&mut line).unwrap();
            }
            _ => panic!("unknown child phase"),
        }
        return;
    }
    let root = isolated_lock_root();
    let owner = acquire_owner(&root.join("owner.lock")).unwrap();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let persistence = Arc::new(JiraPersistence {
        store: Arc::new(PausedStore {
            entered: entered_tx,
            release: std::sync::Mutex::new(release_rx),
            item: std::sync::Mutex::new(None),
        }),
        block_path: root.join("jira-restore-blocked"),
        gate: Arc::new(tokio::sync::Mutex::new(())),
        _owner: owner.clone(),
    });
    let item = crate::jira_credentials::encode_record(
        "worker.atlassian.net".into(),
        "worker@example.test".into(),
        "synthetic-worker-item".into(),
    )
    .unwrap();
    let worker = std::thread::spawn(move || persistence.save_verified(&item, || true));
    entered_rx.recv().unwrap();
    drop(owner);
    let child = |phase: &str| {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env("FLOWGAUGE_INSTANCE_ROOT", &root)
            .env("FLOWGAUGE_INSTANCE_TEST", phase)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };
    child("busy");
    release_tx.send(()).unwrap();
    worker.join().unwrap().unwrap();
    std::fs::write(root.join("jira-restore-blocked"), []).unwrap();
    child("free");
    let mut held = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", TEST, "--nocapture"])
        .env("FLOWGAUGE_INSTANCE_ROOT", &root)
        .env("FLOWGAUGE_INSTANCE_TEST", "hold")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    let mut lines = std::io::BufReader::new(held.stdout.take().unwrap());
    while !ready.contains("INSTANCE_OWNER_READY") {
        ready.clear();
        assert_ne!(
            lines.read_line(&mut ready).unwrap(),
            0,
            "held owner did not start"
        );
    }
    held.kill().unwrap();
    held.wait().unwrap();
    child("free");
    assert!(
        root.join("owner.lock").exists(),
        "the lock file is never removed on exit"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn ownership_failure_never_builds_webview_or_configures_credentials() {
    let root = isolated_lock_root();
    let lock = root.join("owner.lock");
    let _first = acquire_owner(&lock).unwrap();
    let configured = std::cell::Cell::new(0);
    let built = std::cell::Cell::new(0);
    let start = |paths| {
        with_owned_session(paths, |_, _, _| {
            configured.set(configured.get() + 1);
            built.set(built.get() + 1);
        })
    };
    assert!(matches!(
        start(Ok(InstancePaths {
            lock: lock.clone(),
            restore_block: root.join("jira-restore-blocked"),
            github_restore_block: root.join("github-restore-blocked")
        })),
        Err(InstanceIssue::Busy)
    ));
    assert_eq!(InstanceIssue::Busy.message(), "Flowgauge is already running, but this launch could not bring its window forward. Your existing session is still active.");
    assert!(matches!(
        start(Err(InstanceIssue::Unavailable)),
        Err(InstanceIssue::Unavailable)
    ));
    assert_eq!(InstanceIssue::Unavailable.message(), "Flowgauge could not safely open its local session files. Check your user-profile permissions and available disk space, then try again.");
    assert_eq!(configured.get(), 0);
    assert_eq!(built.get(), 0);
    assert!(!root.join("jira-restore-blocked").exists());
    drop(_first);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn main_window_creation_follows_custody_acquisition() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let windows = config["app"]["windows"].as_array().unwrap();
    assert_eq!(windows.len(), 1);
    assert_eq!(windows[0]["label"], "main");
    assert_eq!(windows[0]["create"], false);
    assert_eq!(windows[0]["width"], 1440);
    assert_eq!(windows[0]["height"], 920);
    assert_eq!(windows[0]["minWidth"], 900);
    assert_eq!(windows[0]["minHeight"], 600);
    assert_eq!(windows[0]["titleBarStyle"], "Overlay");
    assert_eq!(windows[0]["hiddenTitle"], true);

    let setup = include_str!("../main.rs")
        .split_once(".setup(|app|")
        .unwrap()
        .1;
    assert!(setup.contains("with_owned_session("));
    let configure = setup.find(".configure_persistence(").unwrap();
    let build = setup.find("WebviewWindowBuilder::from_config").unwrap();
    assert!(configure < build);
    assert!(setup.contains(".decorations("));
    assert!(setup.contains(".initialization_script("));
    let compact: String = setup.chars().filter(|ch| !ch.is_whitespace()).collect();
    assert!(compact.contains("app.config().app.windows"));
    assert!(compact.contains("app.dialog().message(issue.message()).show"));
    assert!(compact.contains("handle.exit(1)"));
}

#[test]
fn activation_before_main_exists_is_delivered_once_ready() {
    let pending = AtomicBool::new(true);
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    drain_activation(&pending, |label| {
        assert_eq!(label, "main");
        None::<FakeWindow>
    });
    assert!(pending.load(Ordering::SeqCst));
    assert!(events.lock().unwrap().is_empty());
    let window = FakeWindow {
        events: events.clone(),
        fail_focus: false,
    };
    drain_activation(&pending, |label| {
        assert_eq!(label, "main");
        Some(window)
    });
    assert!(!pending.load(Ordering::SeqCst));
    assert_eq!(*events.lock().unwrap(), ["show", "unminimize", "focus"]);
}

#[test]
fn activation_shows_unminimizes_and_focuses_existing_main() {
    let pending = AtomicBool::new(true);
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    for _ in 0..2 {
        let window = FakeWindow {
            events: events.clone(),
            fail_focus: false,
        };
        drain_activation(&pending, |label| {
            assert_eq!(label, "main");
            Some(window)
        });
    }
    assert_eq!(*events.lock().unwrap(), ["show", "unminimize", "focus"]);
}

#[test]
fn activation_failure_requests_attention_without_new_window() {
    let pending = AtomicBool::new(true);
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let window = FakeWindow {
        events: events.clone(),
        fail_focus: true,
    };
    let mut lookups = 0;
    drain_activation(&pending, |label| {
        lookups += 1;
        assert_eq!(label, "main");
        Some(window)
    });
    assert_eq!(lookups, 1);
    assert_eq!(
        *events.lock().unwrap(),
        ["show", "unminimize", "focus", "attention"]
    );
}

#[test]
fn single_instance_registration_precedes_other_plugins() {
    let cargo = include_str!("../../Cargo.toml");
    let target = cargo
        .split_once(
            "[target.'cfg(any(target_os = \"linux\", target_os = \"windows\"))'.dependencies]",
        )
        .unwrap()
        .1;
    let target = target.split_once("[profile.release]").unwrap().0;
    assert!(target.contains(
        "tauri-plugin-single-instance = { version = \"=2.5.4\", default-features = false }"
    ));
    let main = include_str!("../main.rs");
    let registration = main.find("tauri_plugin_single_instance::init(").unwrap();
    let logging = main.find(".plugin(diagnostics::log_plugin())").unwrap();
    assert!(registration < logging);
    assert!(main.contains("|app, _args, _cwd|"));
}

#[test]
fn macos_reopen_routes_without_single_instance_plugin() {
    let cargo = include_str!("../../Cargo.toml");
    assert_eq!(cargo.matches("tauri-plugin-single-instance").count(), 1);
    let macos = cargo
        .split_once("[target.'cfg(target_os = \"macos\")'.dependencies]")
        .unwrap()
        .1
        .split_once("[target.'cfg(unix)'.dependencies]")
        .unwrap()
        .0;
    assert!(!macos.contains("single-instance"));
    let main = include_str!("../main.rs");
    assert_eq!(
        main.matches("tauri_plugin_single_instance::init(").count(),
        1
    );
    let before_registration = main
        .split_once("let builder = builder.plugin(tauri_plugin_single_instance::init(")
        .unwrap()
        .0;
    assert_eq!(
        before_registration
            .trim_end()
            .lines()
            .last()
            .unwrap()
            .trim(),
        "#[cfg(any(target_os = \"linux\", target_os = \"windows\"))]"
    );
    assert!(main.contains("#[cfg(target_os = \"macos\")]"));
    assert!(main.contains("RunEvent::Reopen { .. }"));
    assert!(!main.contains("if has_visible_windows"));
    assert!(main.contains("desktop_instance::request_activation(app)"));
}

#[test]
fn macos_contender_cannot_disrupt_later_reopen() {
    const TEST: &str = "desktop_instance::tests::macos_contender_cannot_disrupt_later_reopen";
    if let Ok(root) = std::env::var("FLOWGAUGE_INSTANCE_ROOT") {
        let root = PathBuf::from(root);
        let result = with_owned_session(
            Ok(InstancePaths {
                lock: root.join("owner.lock"),
                restore_block: root.join("jira-restore-blocked"),
                github_restore_block: root.join("github-restore-blocked"),
            }),
            |_, _, _| std::fs::write(root.join("contender-work"), b"unsafe second window").unwrap(),
        );
        assert!(matches!(result, Err(InstanceIssue::Busy)));
        assert!(!root.join("contender-work").exists());
        return;
    }
    let root = isolated_lock_root();
    let owner = acquire_owner(&root.join("owner.lock")).unwrap();
    let pending = AtomicBool::new(false);
    let events = Arc::new(std::sync::Mutex::new(Vec::new()));
    let contender = || {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env("FLOWGAUGE_INSTANCE_ROOT", &root)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{} {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };
    queue_activation(&pending);
    drain_activation(&pending, |_| None::<FakeWindow>);
    contender();
    assert!(pending.load(Ordering::SeqCst));
    drain_activation(&pending, |_| {
        Some(FakeWindow {
            events: events.clone(),
            fail_focus: false,
        })
    });
    assert_eq!(*events.lock().unwrap(), ["show", "unminimize", "focus"]);
    contender();
    queue_activation(&pending);
    drain_activation(&pending, |_| {
        Some(FakeWindow {
            events: events.clone(),
            fail_focus: false,
        })
    });
    assert_eq!(
        *events.lock().unwrap(),
        ["show", "unminimize", "focus", "show", "unminimize", "focus"]
    );
    assert!(!root.join("contender-work").exists());
    drop(owner);
    std::fs::remove_dir_all(root).unwrap();
}
