use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::Path;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum CredentialIssue {
    Corrupt,
    Unavailable,
    Readback,
    TooLarge,
    Filesystem,
    IncompleteForget,
    RestoreBlockFailed,
    Unconfirmed,
    Interrupted,
    Network,
    AuthFailed,
    Forbidden,
    NotIssued,
}

#[cfg(test)]
type BarrierHook = dyn Fn(&'static str) -> Result<(), CredentialIssue>;
#[cfg(test)]
type SyncHook = dyn Fn(&File, &'static str) -> Result<(), CredentialIssue>;

#[cfg(test)]
thread_local! {
    static BARRIER_HOOK: std::cell::RefCell<Option<Box<BarrierHook>>> = const { std::cell::RefCell::new(None) };
    static FILE_SYNC_HOOK: std::cell::RefCell<Option<Box<SyncHook>>> = const { std::cell::RefCell::new(None) };
    static DIRECTORY_SYNC_HOOK: std::cell::RefCell<Option<Box<SyncHook>>> = const { std::cell::RefCell::new(None) };
}

fn barrier_stage(stage: &'static str) -> Result<(), CredentialIssue> {
    #[cfg(test)]
    return BARRIER_HOOK.with(|hook| match hook.borrow().as_ref() {
        Some(callback) => callback(stage),
        None => Ok(()),
    });
    #[cfg(not(test))]
    {
        let _ = stage;
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StoredBasic {
    pub(crate) version: u8,
    pub(crate) site: String,
    pub(crate) email: String,
    pub(crate) token: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StoredOAuth {
    pub(crate) version: u8,
    pub(crate) cloudid: String,
    pub(crate) site: String,
    pub(crate) refresh: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(crate) enum Saved {
    Basic(StoredBasic),
    OAuth(StoredOAuth),
}

pub(crate) const MAX_SECRET_BYTES: usize = 2_560;

fn valid_field(value: &str) -> bool {
    !value.is_empty() && !value.chars().any(char::is_control)
}

fn valid_record(record: &StoredBasic) -> bool {
    record.version == 1
        && crate::jira::valid_site(&record.site)
        && valid_field(&record.email)
        && !record.email.contains(':')
        && valid_field(&record.token)
}

fn valid_oauth_record(record: &StoredOAuth) -> bool {
    record.version == 2
        && crate::jira::valid_cloudid(&record.cloudid)
        && crate::jira::valid_site(&record.site)
        && valid_field(&record.refresh)
}

fn native_file_sync(file: &File) -> Result<(), CredentialIssue> {
    file.sync_all().map_err(|_| CredentialIssue::Filesystem)
}

fn sync_file(file: &File, stage: &'static str) -> Result<(), CredentialIssue> {
    #[cfg(test)]
    if let Some(result) =
        FILE_SYNC_HOOK.with(|hook| hook.borrow().as_ref().map(|sync| sync(file, stage)))
    {
        return result;
    }
    let _ = stage;
    native_file_sync(file)
}

#[cfg(unix)]
fn native_directory_sync(directory: &File) -> Result<(), CredentialIssue> {
    #[cfg(target_os = "macos")]
    {
        use std::os::fd::AsRawFd;
        // Rust's file sync is a full drive flush on Apple; directory entries need fsync.
        if unsafe { libc::fsync(directory.as_raw_fd()) } != 0 {
            return Err(CredentialIssue::Filesystem);
        }
    }
    #[cfg(not(target_os = "macos"))]
    directory
        .sync_all()
        .map_err(|_| CredentialIssue::Filesystem)?;
    Ok(())
}

#[cfg(unix)]
fn sync_directory(path: &Path, stage: &'static str) -> Result<(), CredentialIssue> {
    let directory = File::open(path).map_err(|_| CredentialIssue::Filesystem)?;
    #[cfg(test)]
    if let Some(result) =
        DIRECTORY_SYNC_HOOK.with(|hook| hook.borrow().as_ref().map(|sync| sync(&directory, stage)))
    {
        return result;
    }
    let _ = stage;
    native_directory_sync(&directory)
}

#[cfg(unix)]
fn create_synced_parents(parent: &Path) -> Result<(), CredentialIssue> {
    let mut missing = Vec::new();
    let mut at = parent;
    loop {
        match fs::symlink_metadata(at) {
            Ok(metadata) if metadata.is_dir() => break,
            Ok(_) => return Err(CredentialIssue::Filesystem),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                missing.push(at.to_path_buf());
                at = at.parent().ok_or(CredentialIssue::Filesystem)?;
            }
            Err(_) => return Err(CredentialIssue::Filesystem),
        }
    }
    for directory in missing.into_iter().rev() {
        fs::create_dir(&directory).map_err(|_| CredentialIssue::Filesystem)?;
        barrier_stage("create-dir")?;
        sync_directory(&directory, "sync-new-dir")?;
        sync_directory(
            directory.parent().ok_or(CredentialIssue::Filesystem)?,
            "sync-parent-dir",
        )?;
    }
    Ok(())
}

pub(crate) fn establish_restore_block(path: &Path) -> Result<File, CredentialIssue> {
    let parent = path.parent().ok_or(CredentialIssue::Filesystem)?;
    #[cfg(unix)]
    create_synced_parents(parent)?;
    #[cfg(windows)]
    if !parent.is_dir() {
        return Err(CredentialIssue::Filesystem);
    }
    #[cfg(windows)]
    use std::os::windows::fs::OpenOptionsExt;
    let mut options = OpenOptions::new();
    options.read(true).write(true).create_new(true);
    #[cfg(windows)]
    options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_WRITE_THROUGH);
    let block = match options.open(path) {
        Ok(file) => {
            barrier_stage("create-block")?;
            file
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(path)
                .map_err(|_| CredentialIssue::Filesystem)?
                .file_type()
                .is_file()
            {
                return Err(CredentialIssue::Filesystem);
            }
            let mut existing = OpenOptions::new();
            existing.read(true).write(true);
            #[cfg(windows)]
            existing.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_WRITE_THROUGH);
            let file = existing
                .open(path)
                .map_err(|_| CredentialIssue::Filesystem)?;
            barrier_stage("open-block")?;
            file
        }
        Err(_) => return Err(CredentialIssue::Filesystem),
    };
    if !block
        .metadata()
        .map_err(|_| CredentialIssue::Filesystem)?
        .is_file()
    {
        return Err(CredentialIssue::Filesystem);
    }
    sync_file(&block, "sync-block")?;
    #[cfg(unix)]
    {
        sync_directory(parent, "sync-block-parent")?;
        #[cfg(target_os = "macos")]
        {
            sync_file(&block, "mac-full-sync-block")?;
        }
    }
    Ok(block)
}

pub(crate) fn clear_restore_block(path: &Path, block: File) -> Result<(), CredentialIssue> {
    #[cfg(windows)]
    drop(block);
    fs::remove_file(path).map_err(|_| CredentialIssue::Filesystem)?;
    barrier_stage("clear-unlink")?;
    #[cfg(unix)]
    {
        sync_directory(
            path.parent().ok_or(CredentialIssue::Filesystem)?,
            "clear-parent-sync",
        )?;
        #[cfg(target_os = "macos")]
        {
            sync_file(&block, "mac-clear-full-sync")?;
        }
        #[cfg(not(target_os = "macos"))]
        drop(block);
    }
    match restore_block_present(path) {
        Ok(false) => Ok(()),
        _ => Err(CredentialIssue::Filesystem),
    }
}

pub(crate) fn restore_block_present(path: &Path) -> Result<bool, CredentialIssue> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => {
            // Windows reports a file in place of a parent directory as NotFound; Unix says ENOTDIR.
            for ancestor in path.ancestors().skip(1) {
                match fs::metadata(ancestor) {
                    Ok(metadata) if metadata.is_dir() => return Ok(false),
                    Ok(_) => return Err(CredentialIssue::Filesystem),
                    Err(error) if error.kind() == ErrorKind::NotFound => {}
                    Err(_) => return Err(CredentialIssue::Filesystem),
                }
            }
            Ok(false)
        }
        Err(_) => Err(CredentialIssue::Filesystem),
    }
}

pub(crate) trait CredentialStore: Send + Sync {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue>;
    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue>;
    fn delete(&self) -> Result<(), CredentialIssue>;
}

pub(crate) struct NativeCredentialStore {
    service: String,
    account: String,
}

impl NativeCredentialStore {
    pub(crate) fn production() -> Self {
        let scope = env!("FLOWGAUGE_JIRA_BUILT_CREDENTIAL_SCOPE");
        let account = if scope.is_empty() {
            "jira.basic.v1".into()
        } else {
            format!("jira.basic.v1.{scope}")
        };
        Self {
            service: "app.flowgauge.desktop".into(),
            account,
        }
    }

    pub(crate) fn github() -> Self {
        Self {
            service: "app.flowgauge.desktop".into(),
            account: "github.user.v1".into(),
        }
    }

    #[cfg(test)]
    fn isolated(service: String) -> Self {
        Self {
            service,
            account: "jira.basic.v1".into(),
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
impl CredentialStore for NativeCredentialStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        let entry = keyring::Entry::new(&self.service, &self.account)
            .map_err(|_| CredentialIssue::Unavailable)?;
        match entry.get_secret() {
            Ok(bytes) => Ok(Some(bytes)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(CredentialIssue::Unavailable),
        }
    }

    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        let entry = keyring::Entry::new(&self.service, &self.account)
            .map_err(|_| CredentialIssue::Unavailable)?;
        entry
            .set_secret(bytes)
            .map_err(|_| CredentialIssue::Unavailable)
    }

    fn delete(&self) -> Result<(), CredentialIssue> {
        let entry = keyring::Entry::new(&self.service, &self.account)
            .map_err(|_| CredentialIssue::Unavailable)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err(CredentialIssue::IncompleteForget),
        }
        Ok(())
    }
}

#[cfg(any(windows, test))]
fn target_name(account: &str, service: &str) -> String {
    format!("{account}.{service}")
}

#[cfg(windows)]
impl NativeCredentialStore {
    fn target(&self) -> Vec<u16> {
        let name = target_name(&self.account, &self.service);
        name.encode_utf16().chain(std::iter::once(0)).collect()
    }
}

#[cfg(windows)]
impl CredentialStore for NativeCredentialStore {
    fn load(&self) -> Result<Option<Vec<u8>>, CredentialIssue> {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
        use windows_sys::Win32::Security::Credentials::{
            CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
        };
        let target = self.target();
        let mut pointer: *mut CREDENTIALW = std::ptr::null_mut();
        // CredReadW allocates this pointer; CredFree owns its single release below.
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pointer) } == 0 {
            return if unsafe { GetLastError() } == ERROR_NOT_FOUND {
                Ok(None)
            } else {
                Err(CredentialIssue::Unavailable)
            };
        }
        if pointer.is_null() {
            return Err(CredentialIssue::Unavailable);
        }
        let record = unsafe { &*pointer };
        let len = record.CredentialBlobSize as usize;
        let result = if len > MAX_SECRET_BYTES || (len > 0 && record.CredentialBlob.is_null()) {
            Err(CredentialIssue::Corrupt)
        } else if len == 0 {
            Ok(Some(Vec::new()))
        } else {
            // The bounded blob is copied before the native allocation is released.
            Ok(Some(
                unsafe { std::slice::from_raw_parts(record.CredentialBlob, len) }.to_vec(),
            ))
        };
        unsafe { CredFree(pointer.cast()) };
        result
    }

    fn save(&self, bytes: &[u8]) -> Result<(), CredentialIssue> {
        use windows_sys::Win32::Security::Credentials::{
            CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
        };
        if bytes.len() > MAX_SECRET_BYTES {
            return Err(CredentialIssue::TooLarge);
        }
        let mut target = self.target();
        let mut user: Vec<u16> = self
            .account
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut blob = bytes.to_vec();
        let credential = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            UserName: user.as_mut_ptr(),
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            ..Default::default()
        };
        // CredWriteW borrows these bounded buffers for the duration of the call.
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            return Err(CredentialIssue::Unavailable);
        }
        Ok(())
    }

    fn delete(&self) -> Result<(), CredentialIssue> {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
        use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
        let target = self.target();
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0
            && unsafe { GetLastError() } != ERROR_NOT_FOUND
        {
            return Err(CredentialIssue::IncompleteForget);
        }
        Ok(())
    }
}

pub(crate) struct JiraPersistence {
    pub(crate) store: std::sync::Arc<dyn CredentialStore>,
    pub(crate) block_path: std::path::PathBuf,
    pub(crate) gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    pub(crate) _owner: std::sync::Arc<crate::desktop_instance::InstanceOwner>,
}

impl JiraPersistence {
    pub(crate) fn blocked(&self) -> Result<bool, CredentialIssue> {
        restore_block_present(&self.block_path)
    }

    pub(crate) fn load_if_unblocked(&self) -> Result<Option<Saved>, CredentialIssue> {
        if self.blocked()? {
            return Err(CredentialIssue::IncompleteForget);
        }
        self.store
            .load()?
            .map(|bytes| decode_saved(&bytes))
            .transpose()
    }

    pub(crate) fn save_verified(
        &self,
        bytes: &[u8],
        current: impl Fn() -> bool,
    ) -> Result<(), CredentialIssue> {
        save_verified_in(&*self.store, bytes, current, |readback| {
            decode_saved(readback).is_ok()
        })
    }

    pub(crate) fn delete_verified(
        &self,
        current: impl Fn() -> bool,
    ) -> Result<(), CredentialIssue> {
        delete_verified_in(&*self.store, current)
    }
}

pub(crate) fn save_verified_in(
    store: &dyn CredentialStore,
    bytes: &[u8],
    current: impl Fn() -> bool,
    valid: impl Fn(&[u8]) -> bool,
) -> Result<(), CredentialIssue> {
    if !current() {
        return Err(CredentialIssue::Interrupted);
    }
    store.save(bytes)?;
    if !current() {
        return Err(CredentialIssue::Interrupted);
    }
    let readback = store
        .load()
        .map_err(|_| CredentialIssue::Readback)?
        .ok_or(CredentialIssue::Readback)?;
    if !current() {
        return Err(CredentialIssue::Interrupted);
    }
    if readback != bytes || !valid(&readback) {
        return Err(CredentialIssue::Readback);
    }
    Ok(())
}

pub(crate) fn delete_verified_in(
    store: &dyn CredentialStore,
    current: impl Fn() -> bool,
) -> Result<(), CredentialIssue> {
    if !current() {
        return Err(CredentialIssue::Interrupted);
    }
    store.delete()?;
    if !current() {
        return Err(CredentialIssue::Interrupted);
    }
    if store
        .load()
        .map_err(|_| CredentialIssue::IncompleteForget)?
        .is_some()
    {
        return Err(CredentialIssue::IncompleteForget);
    }
    if !current() {
        return Err(CredentialIssue::Interrupted);
    }
    Ok(())
}

pub(crate) fn encode_record(
    site: String,
    email: String,
    token: String,
) -> Result<Vec<u8>, CredentialIssue> {
    let record = StoredBasic {
        version: 1,
        site,
        email,
        token,
    };
    if !valid_record(&record) {
        return Err(CredentialIssue::Corrupt);
    }
    let bytes = serde_json::to_vec(&record).map_err(|_| CredentialIssue::Corrupt)?;
    if bytes.len() > MAX_SECRET_BYTES {
        return Err(CredentialIssue::TooLarge);
    }
    Ok(bytes)
}

pub(crate) fn encode_oauth_record(
    cloudid: String,
    site: String,
    refresh: String,
) -> Result<Vec<u8>, CredentialIssue> {
    let record = StoredOAuth {
        version: 2,
        cloudid,
        site,
        refresh,
    };
    if !valid_oauth_record(&record) {
        return Err(CredentialIssue::Corrupt);
    }
    let bytes = serde_json::to_vec(&record).map_err(|_| CredentialIssue::Corrupt)?;
    if bytes.len() > MAX_SECRET_BYTES {
        return Err(CredentialIssue::TooLarge);
    }
    Ok(bytes)
}

pub(crate) fn decode_saved(bytes: &[u8]) -> Result<Saved, CredentialIssue> {
    if bytes.len() > MAX_SECRET_BYTES {
        return Err(CredentialIssue::TooLarge);
    }
    let saved: Saved = serde_json::from_slice(bytes).map_err(|_| CredentialIssue::Corrupt)?;
    let valid = match &saved {
        Saved::Basic(record) => valid_record(record),
        Saved::OAuth(record) => valid_oauth_record(record),
    };
    if !valid {
        return Err(CredentialIssue::Corrupt);
    }
    Ok(saved)
}

#[cfg(test)]
mod tests;
