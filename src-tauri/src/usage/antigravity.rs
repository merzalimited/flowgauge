use super::codex::normalise_directory;
use super::discovery::file_name;
use super::repositories::{valid_work_item_number, RepositoryRule};
use super::view_readable::view_readable;
use super::{
    jsonl_lines, OutputSource, RowKind, Thread, TranscriptRead, UsageRow, RUNTIME_ANTIGRAVITY,
};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};

use rusqlite::{Connection, MAIN_DB};
use serde::Deserialize;

// Antigravity's folder under the home folder.
pub(super) const ROOT: &str = ".gemini/antigravity-cli";
const DATABASE: &str = "conversation_summaries.db";
const MAX_DATABASE_BYTES: u64 = 512 * 1024 * 1024;

// The conversation list's three readable columns. `title` and `preview` hold conversation text, so
// the projection names its columns and runs only once the schema shows them stored in a table: a
// view or a generated column could pass that text off under an allowed name.
const SCHEMA_TYPE: &str = "SELECT type FROM sqlite_schema WHERE name = 'conversation_summaries'";
const STORED_COLUMNS: &str = "SELECT count(*) FROM pragma_table_xinfo('conversation_summaries') \
     WHERE hidden = 0 AND name IN ('conversation_id', 'workspace_uris', 'parent_conversation_id')";
const PROJECTION: &str =
    "SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries";

#[derive(Deserialize)]
struct LineType {
    #[serde(rename = "type")]
    kind: String,
}

// Exactly the keys a Turn needs; content, thinking and tool calls are passed over unkept.
#[derive(Deserialize)]
struct TurnLine {
    created_at: String,
    model: String,
    step_index: Option<u64>,
    input_tokens: u64,
    cache_read_tokens: u64,
    output_tokens: u64,
}

enum Admission {
    NotATurn,
    Skipped,
    Unkeyed,
    Turn(Box<UsageRow>),
}

// The Turns of one conversation's transcript, `brain/<conversation>/.system_generated/logs/
// transcript.jsonl`, keyed `<conversation>:<step index>`. Folder, thread and branch wait for the
// workspace step.
pub(super) fn read_antigravity_transcript(
    bytes: &[u8],
    transcript: &Path,
) -> (BTreeMap<String, UsageRow>, TranscriptRead) {
    let conversation = transcript.ancestors().nth(3).map_or("", file_name);
    let mut yielded = TranscriptRead::default();
    let mut own_turns = BTreeMap::new();
    for line in jsonl_lines(bytes) {
        match admit(line, conversation) {
            Admission::Turn(row) => {
                own_turns.insert(row.turn_id.clone(), *row);
            }
            Admission::Skipped => yielded.skipped += 1,
            Admission::Unkeyed => yielded.unkeyed += 1,
            Admission::NotATurn => {}
        }
    }
    yielded.turn_ids = own_turns.keys().cloned().collect();
    (own_turns, yielded)
}

fn admit(line: &[u8], conversation: &str) -> Admission {
    let Ok(LineType { kind }) = serde_json::from_slice::<LineType>(line) else {
        return Admission::Skipped;
    };
    if kind != "PLANNER_RESPONSE" {
        return Admission::NotATurn;
    }
    let Ok(turn) = serde_json::from_slice::<TurnLine>(line) else {
        return Admission::Skipped;
    };
    let Some(step) = turn.step_index else {
        return Admission::Unkeyed;
    };
    let row = UsageRow {
        kind: RowKind::Turn,
        runtime: RUNTIME_ANTIGRAVITY.to_string(),
        turn_id: format!("{conversation}:{step}"),
        session_id: conversation.to_string(),
        timestamp: turn.created_at,
        model: turn.model,
        input_tokens: turn.input_tokens,
        output_tokens: turn.output_tokens,
        output_recorded: Some(true),
        output_source: Some(OutputSource::Transcript),
        cache_read_tokens: Some(turn.cache_read_tokens),
        cache_write_5m_tokens: None,
        cache_write_1h_tokens: None,
        cache_write_tokens: None,
        thinking_tokens: None,
        thread: Thread::Main,
        agent_type: None,
        working_directory: String::new(),
        branch: None,
        // Set for every row by resolve_repositories before the rows leave merge_turns.
        repository: None,
        repository_rule: RepositoryRule::Unattributed,
        start_type: None,
        codex_work_item: None,
    };
    if !row.model.is_empty() && view_readable(&row) {
        Admission::Turn(Box::new(row))
    } else {
        Admission::Skipped
    }
}

// What the conversation list says of one conversation.
#[derive(PartialEq)]
pub(super) struct WorkspaceRow {
    folder: String,
    branch: Option<String>,
    thread: Thread,
}

// The conversation list by conversation id, and whether it was `read`, `missing` or `unreadable`.
pub(super) struct Workspaces {
    pub(super) status: &'static str,
    pub(super) rows: HashMap<String, WorkspaceRow>,
}

impl Workspaces {
    fn unreadable() -> Self {
        Self {
            status: "unreadable",
            rows: HashMap::new(),
        }
    }
}

// Reads the conversation list once through `open_contained` into memory, never writing it to disk.
// A link anywhere on its path, or a list SQLite cannot load or whose schema is not the expected
// stored table, is `unreadable`.
pub(super) fn read_workspaces(home: &Path) -> Workspaces {
    if root_folders(home).any(|folder| fs::symlink_metadata(folder).is_ok_and(|m| m.is_symlink())) {
        return Workspaces::unreadable();
    }
    match fs::symlink_metadata(home.join(ROOT).join(DATABASE)) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Workspaces {
                status: "missing",
                rows: HashMap::new(),
            }
        }
        Ok(metadata) if metadata.is_file() => {}
        _ => return Workspaces::unreadable(),
    }
    match database_bytes(home).and_then(|bytes| summaries(bytes).ok().flatten()) {
        Some(rows) => Workspaces {
            status: "read",
            rows,
        },
        None => Workspaces::unreadable(),
    }
}

fn database_bytes(home: &Path) -> Option<Vec<u8>> {
    let file = open_contained(home, &Path::new(ROOT).join(DATABASE)).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_DATABASE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MAX_DATABASE_BYTES).then_some(bytes)
}

// None when the schema is not the stored table the projection expects.
fn summaries(mut bytes: Vec<u8>) -> rusqlite::Result<Option<HashMap<String, WorkspaceRow>>> {
    // SQLite refuses to deserialise a WAL database; its documented work-around is to mark the
    // copy's file format (header bytes 18 and 19) as rollback-journal. The `-wal` file is not read.
    if let Some(format) = bytes.get_mut(18..20) {
        format.fill(1);
    }
    let mut connection = Connection::open_in_memory()?;
    connection.deserialize_read_exact(MAIN_DB, &bytes[..], bytes.len(), true)?;
    let types = connection
        .prepare(SCHEMA_TYPE)?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let stored: i64 = connection.query_row(STORED_COLUMNS, [], |row| row.get(0))?;
    if types != ["table"] || stored != 3 {
        return Ok(None);
    }
    let mut statement = connection.prepare(PROJECTION)?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, Option<String>>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ))
    })?;
    let mut workspaces = HashMap::new();
    let mut conflicting = HashSet::new();
    for row in rows {
        let (Some(conversation), uris, parent) = row? else {
            continue;
        };
        let folder = uris.as_deref().map(workspace_folder).unwrap_or_default();
        let workspace = WorkspaceRow {
            branch: job_branch(&folder),
            folder,
            thread: if parent.is_some_and(|parent| !parent.is_empty()) {
                Thread::Subagent
            } else {
                Thread::Main
            },
        };
        // A conversation listed twice with different values has no one folder to trust, so it stays
        // unattributed.
        if workspaces
            .get(&conversation)
            .is_some_and(|known| *known != workspace)
        {
            conflicting.insert(conversation.clone());
        }
        workspaces.entry(conversation).or_insert(workspace);
    }
    workspaces.retain(|conversation, _| !conflicting.contains(conversation));
    Ok(Some(workspaces))
}

// The folder of a `workspace_uris` array holding exactly one element: a `file:///` URL as the
// Codex reader normalises it, or a bare `file://<name>`, which only the heuristic rule can
// attribute. Anything else, a name carrying credentials or a backslashed path included, is "".
fn workspace_folder(uris: &str) -> String {
    let Ok(uris) = serde_json::from_str::<Vec<String>>(uris) else {
        return String::new();
    };
    let [uri] = uris.as_slice() else {
        return String::new();
    };
    if uri.starts_with("file:///") {
        return normalise_directory(uri).unwrap_or_default();
    }
    match uri.strip_prefix("file://") {
        Some(name)
            if (1..=255).contains(&name.len())
                && !matches!(name, "." | "..")
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte)) =>
        {
            name.to_string()
        }
        _ => String::new(),
    }
}

// A folder that is a job worktree, `<repository>/.claude/worktrees/job-<N>`, works on `job/<N>`.
fn job_branch(folder: &str) -> Option<String> {
    let (_, number) = folder.rsplit_once("/.claude/worktrees/job-")?;
    valid_work_item_number(number).then(|| format!("job/{number}"))
}

// The attribution a conversation's stored rows verified, taken from its first row with a folder in
// store order: one conversation has one workspace and one parent.
pub(super) struct Attribution {
    working_directory: String,
    repository: Option<String>,
    repository_rule: RepositoryRule,
    branch: Option<String>,
    thread: Thread,
}

pub(super) fn saved_attribution(
    store: &BTreeMap<(String, String), UsageRow>,
) -> HashMap<String, Attribution> {
    let mut saved = HashMap::new();
    for row in store
        .values()
        .filter(|row| row.runtime == RUNTIME_ANTIGRAVITY && !row.working_directory.is_empty())
    {
        saved
            .entry(row.session_id.clone())
            .or_insert_with(|| Attribution {
                working_directory: row.working_directory.clone(),
                repository: row.repository.clone(),
                repository_rule: row.repository_rule,
                branch: row.branch.clone(),
                thread: row.thread,
            });
    }
    saved
}

// Gives each Antigravity row with no folder its conversation's saved attribution, else the folder,
// thread and branch the conversation list records for it, so a removed worktree or an unreadable
// list never strips what earlier runs verified. A row still without one is filled on a later run.
pub(super) fn fill_workspaces(
    store: &mut BTreeMap<(String, String), UsageRow>,
    saved: &HashMap<String, Attribution>,
    workspaces: &Workspaces,
) {
    for row in store
        .values_mut()
        .filter(|row| row.runtime == RUNTIME_ANTIGRAVITY && row.working_directory.is_empty())
    {
        if let Some(saved) = saved.get(&row.session_id) {
            row.working_directory = saved.working_directory.clone();
            row.repository = saved.repository.clone();
            row.repository_rule = saved.repository_rule;
            row.branch = saved.branch.clone();
            row.thread = saved.thread;
        } else if let Some(workspace) = workspaces.rows.get(&row.session_id) {
            row.working_directory = workspace.folder.clone();
            row.branch = workspace.branch.clone();
            row.thread = workspace.thread;
        }
    }
}

// Opens `home/relative` one component at a time, each relative to the folder handle already open,
// refusing a link at any component below `home`, so a link swapped in after discovery is never
// followed.
// A link or a non-file is refused with InvalidInput; any other failure is the system's error.
#[cfg(unix)]
pub(super) fn open_contained(home: &Path, relative: &Path) -> io::Result<File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let open = |folder: Option<&OwnedFd>,
                name: &OsStr,
                flags: libc::c_int|
     -> io::Result<OwnedFd> {
        let name = CString::new(name.as_bytes())?;
        // SAFETY: `name` is a NUL-terminated string that outlives the call, and `folder` is an
        // open descriptor this function owns.
        let fd = unsafe {
            match folder {
                None => libc::open(name.as_ptr(), flags),
                Some(folder) => libc::openat(folder.as_raw_fd(), name.as_ptr(), flags),
            }
        };
        if fd < 0 {
            let error = io::Error::last_os_error();
            // O_NOFOLLOW reports a link below `home` as ELOOP, or as ENOTDIR where a folder is opened: a
            // refusal, not a failed read.
            return Err(match (folder, error.raw_os_error()) {
                (Some(_), Some(libc::ELOOP | libc::ENOTDIR)) => io::ErrorKind::InvalidInput.into(),
                _ => error,
            });
        }
        // SAFETY: `fd` is a descriptor the call above just opened and nothing else owns.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    };
    let (folders, file) = components(relative)?;
    let mut folder = open(
        None,
        home.as_os_str(),
        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
    )?;
    for name in folders {
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        folder = open(Some(&folder), name, flags)?;
    }
    // O_NONBLOCK: opening a pipe swapped in after discovery must fail the check below, not wait for a writer.
    let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
    let file = File::from(open(Some(&folder), file, flags)?);
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

// Windows has no `openat`, so each folder from `home` down is opened as itself, not as the target
// of a link or junction, and held without delete sharing until the file is open: no folder
// already checked can be renamed, deleted or replaced meanwhile.
#[cfg(windows)]
pub(super) fn open_contained(home: &Path, relative: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    let open = |path: &Path, flags: u32| {
        fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(flags)
            .open(path)
    };
    let (folders, file) = components(relative)?;
    let mut path = home.to_path_buf();
    let mut held = vec![open(&path, FILE_FLAG_BACKUP_SEMANTICS)?];
    for name in folders {
        path.push(name);
        let folder = open(
            &path,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        )?;
        let metadata = folder.metadata()?;
        if !metadata.is_dir() || metadata.is_symlink() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        held.push(folder);
    }
    path.push(file);
    let file = open(&path, FILE_FLAG_OPEN_REPARSE_POINT)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.is_symlink() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

// A relative path's folder names and its file name; any other component is refused.
fn components(relative: &Path) -> io::Result<(Vec<&OsStr>, &OsStr)> {
    let mut names = relative
        .components()
        .map(|component| match component {
            Component::Normal(name) => Ok(name),
            _ => Err(io::Error::from(io::ErrorKind::InvalidInput)),
        })
        .collect::<io::Result<Vec<_>>>()?;
    let file = names.pop().ok_or(io::ErrorKind::InvalidInput)?;
    Ok((names, file))
}

// `.gemini`, `antigravity-cli` and `brain` under `home`, the folders down to the conversations,
// none of which may be a link.
pub(super) fn root_folders(home: &Path) -> impl Iterator<Item = PathBuf> {
    [".gemini", "antigravity-cli", "brain"]
        .into_iter()
        .scan(home.to_path_buf(), |folder, name| {
            folder.push(name);
            Some(folder.clone())
        })
}

// A transcript's bytes, read through `open_contained`.
pub(super) fn read_contained(home: &Path, path: &Path) -> io::Result<Vec<u8>> {
    let relative = path
        .strip_prefix(home)
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut bytes = Vec::new();
    open_contained(home, relative)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}
