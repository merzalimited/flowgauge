use std::fs::{File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Default)]
pub(crate) struct PendingActivation(AtomicBool);

trait ActivationWindow {
    fn show(&self) -> Result<(), ()>;
    fn unminimize(&self) -> Result<(), ()>;
    fn focus(&self) -> Result<(), ()>;
    fn attention(&self);
}

impl<R: tauri::Runtime> ActivationWindow for tauri::WebviewWindow<R> {
    fn show(&self) -> Result<(), ()> {
        tauri::WebviewWindow::show(self).map_err(|_| ())
    }
    fn unminimize(&self) -> Result<(), ()> {
        tauri::WebviewWindow::unminimize(self).map_err(|_| ())
    }
    fn focus(&self) -> Result<(), ()> {
        tauri::WebviewWindow::set_focus(self).map_err(|_| ())
    }
    fn attention(&self) {
        if self
            .request_user_attention(Some(tauri::UserAttentionType::Informational))
            .is_err()
        {
            log::warn!("desktop-activation-attention-failed");
        }
    }
}

fn drain_activation<W: ActivationWindow>(
    pending: &AtomicBool,
    lookup: impl FnOnce(&str) -> Option<W>,
) {
    let Some(window) = lookup("main") else {
        return;
    };
    if pending.swap(false, Ordering::SeqCst) {
        let failed =
            window.show().is_err() | window.unminimize().is_err() | window.focus().is_err();
        if failed {
            log::warn!("desktop-activation-failed");
            window.attention();
        }
    }
}

pub(crate) fn activate_existing_main<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    let pending = app.state::<PendingActivation>();
    drain_activation(&pending.0, |label| app.get_webview_window(label));
}

fn queue_activation(pending: &AtomicBool) {
    pending.store(true, Ordering::SeqCst);
}

pub(crate) fn request_activation<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    queue_activation(&app.state::<PendingActivation>().0);
    let handle = app.clone();
    if app
        .run_on_main_thread(move || activate_existing_main(&handle))
        .is_err()
    {
        log::warn!("desktop-activation-schedule-failed");
    }
}

pub(crate) struct InstancePaths {
    pub(crate) lock: PathBuf,
    pub(crate) restore_block: PathBuf,
    pub(crate) github_restore_block: PathBuf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InstanceIssue {
    Busy,
    Unavailable,
}

impl InstanceIssue {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Busy => "Flowgauge is already running, but this launch could not bring its window forward. Your existing session is still active.",
            Self::Unavailable => "Flowgauge could not safely open its local session files. Check your user-profile permissions and available disk space, then try again.",
        }
    }
}

pub(crate) struct InstanceOwner {
    _file: Option<File>,
    #[cfg(test)]
    pub(crate) test_cleanup: Option<PathBuf>,
}

#[cfg(test)]
impl Drop for InstanceOwner {
    fn drop(&mut self) {
        drop(self._file.take());
        if let Some(path) = &self.test_cleanup {
            std::fs::remove_file(path).expect("remove isolated test lock after release");
        }
    }
}

pub(crate) fn acquire_owner(path: &Path) -> Result<Arc<InstanceOwner>, InstanceIssue> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_file() => {}
        Ok(_) => return Err(InstanceIssue::Unavailable),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err(InstanceIssue::Unavailable),
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| InstanceIssue::Unavailable)?;
    let metadata = file.metadata().map_err(|_| InstanceIssue::Unavailable)?;
    if !metadata.is_file() || metadata.len() != 0 {
        return Err(InstanceIssue::Unavailable);
    }
    match file.try_lock() {
        Ok(()) => Ok(Arc::new(InstanceOwner {
            _file: Some(file),
            #[cfg(test)]
            test_cleanup: None,
        })),
        Err(std::fs::TryLockError::WouldBlock) => Err(InstanceIssue::Busy),
        Err(_) => Err(InstanceIssue::Unavailable),
    }
}

pub(crate) fn with_owned_session<T>(
    paths: Result<InstancePaths, InstanceIssue>,
    start: impl FnOnce(Arc<InstanceOwner>, PathBuf, PathBuf) -> T,
) -> Result<T, InstanceIssue> {
    let paths = paths?;
    let owner = acquire_owner(&paths.lock)?;
    Ok(start(
        owner,
        paths.restore_block,
        paths.github_restore_block,
    ))
}

#[cfg(unix)]
fn account_home() -> Result<PathBuf, InstanceIssue> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;

    let mut capacity = 1024;
    loop {
        let mut buffer = vec![0_u8; capacity];
        let mut record = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut found = std::ptr::null_mut();
        let result = unsafe {
            libc::getpwuid_r(
                libc::geteuid(),
                record.as_mut_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                &mut found,
            )
        };
        if result == libc::ERANGE {
            capacity = capacity.checked_mul(2).ok_or(InstanceIssue::Unavailable)?;
            if capacity > 1024 * 1024 {
                return Err(InstanceIssue::Unavailable);
            }
            continue;
        }
        if result != 0 || found.is_null() {
            return Err(InstanceIssue::Unavailable);
        }
        let record = unsafe { record.assume_init() };
        if record.pw_dir.is_null() {
            return Err(InstanceIssue::Unavailable);
        }
        let home = PathBuf::from(std::ffi::OsStr::from_bytes(unsafe {
            CStr::from_ptr(record.pw_dir).to_bytes()
        }));
        if !home.is_absolute() || !home.is_dir() {
            return Err(InstanceIssue::Unavailable);
        }
        return Ok(home);
    }
}

#[cfg(unix)]
fn account_paths() -> Result<InstancePaths, InstanceIssue> {
    let home = account_home()?;
    #[cfg(target_os = "linux")]
    let data = home.join(".local/share/app.flowgauge.desktop");
    #[cfg(target_os = "macos")]
    let data = home.join("Library/Application Support/app.flowgauge.desktop");
    Ok(InstancePaths {
        lock: home.join(".flowgauge-desktop.instance.lock"),
        restore_block: data.join("jira-restore-blocked"),
        github_restore_block: data.join("github-restore-blocked"),
    })
}

#[cfg(unix)]
pub(crate) fn production_paths<R: tauri::Runtime>(
    _app: &tauri::AppHandle<R>,
) -> Result<InstancePaths, InstanceIssue> {
    account_paths()
}

#[cfg(windows)]
pub(crate) fn production_paths<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<InstancePaths, InstanceIssue> {
    use tauri::Manager;
    let local = app
        .path()
        .local_data_dir()
        .map_err(|_| InstanceIssue::Unavailable)?;
    if !local.is_absolute() || !local.is_dir() {
        return Err(InstanceIssue::Unavailable);
    }
    Ok(InstancePaths {
        lock: local.join("app.flowgauge.desktop.instance.lock"),
        restore_block: local.join("app.flowgauge.desktop-jira-restore-blocked"),
        github_restore_block: local.join("app.flowgauge.desktop-github-restore-blocked"),
    })
}

#[cfg(test)]
mod tests;
