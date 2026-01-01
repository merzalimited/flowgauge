// The file primitives the at-rest GitHub caches share: a bounded read that tells a missing file from
// an unreadable one, an owner-only write that renames a temp file over the file, and a removal that
// takes the temp file a write leaves too. Each cache owns its file's format and its error handling.

use std::fs;
use std::io::{self, Read, Write};
use std::path::Path;

// The file's bytes, up to one past the limit; None when there is no file, an error when it exists
// and could not be opened or read.
pub(super) fn read_bounded(path: &Path, max: u64) -> io::Result<Option<Vec<u8>>> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

// The file a write builds before it renames it into place.
fn temp_file(path: &Path) -> std::ffi::OsString {
    let mut temp = path.as_os_str().to_owned();
    temp.push(".tmp");
    temp
}

// The folder is created when missing. The temp file is created fresh, owner-only on unix, and renamed
// over the file, so a reader sees the old file or the new one and never a stale temp's permissions;
// on Windows the per-user app data folder's access list is what keeps it private.
pub(super) fn write_owner_only(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let temp = temp_file(path);
    // A removal that fails leaves the temp in place, and `create_new` then refuses it.
    let _ = fs::remove_file(&temp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(&temp)?.write_all(bytes)?;
    fs::rename(&temp, path)
}

// False when a file is still there, the temp file a write left included; both are always attempted.
pub(super) fn remove_with_temp(path: &Path) -> bool {
    let removed = |file: &Path| match fs::remove_file(file) {
        Ok(()) => true,
        Err(e) => e.kind() == io::ErrorKind::NotFound,
    };
    removed(path) & removed(Path::new(&temp_file(path)))
}
