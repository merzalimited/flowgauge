// The file primitives for the JSON files an earlier version kept the GitHub caches in: a bounded read
// that tells a missing file from an unreadable one, for the import, and a removal that takes the temp
// file a write left too, for Disconnect.

use std::fs;
use std::io::{self, Read};
use std::path::Path;

// The file's bytes, up to one past the limit; None when there is no file, an error when it exists
// and could not be opened or read. Anything but a regular file is refused before it is opened, since
// opening a named pipe can block.
pub(super) fn read_bounded(path: &Path, max: u64) -> io::Result<Option<Vec<u8>>> {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Err(io::Error::other("not a regular file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(max + 1)
        .read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

// The file a write built before it renamed it into place.
fn temp_file(path: &Path) -> std::ffi::OsString {
    let mut temp = path.as_os_str().to_owned();
    temp.push(".tmp");
    temp
}

// False when a file is still there, the temp file a write left included; both are always attempted.
pub(super) fn remove_with_temp(path: &Path) -> bool {
    let removed = |file: &Path| match fs::remove_file(file) {
        Ok(()) => true,
        Err(e) => e.kind() == io::ErrorKind::NotFound,
    };
    removed(path) & removed(Path::new(&temp_file(path)))
}
