// The saved Usage pull request list: one payload in the desktop database, beside the CI cache,
// that lets a later Usage pull request load show the list it read last once GitHub confirms the sign-in still reads
// that repository. The payload holds the
// login it was saved under and, per repository read under that login, the repository's identity,
// when it was read and its pull requests in the shape the page receives; nothing else.
//
// The payload is untrusted on the way back in: anything outside the shape written here makes the
// whole payload corrupt, never returned and replaced at the next save. A database that could not be
// read is not written, so what it holds stays.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::desktop_db::{self, SavedIssue};
use super::saved_file::read_bounded;
use super::usage::{read_usage_pull_request, UsagePullRequest, UsagePullRequestRead};
use super::{
    github_instant, repository_instant, repository_node_id, valid_login, GithubRepositoryChoice,
    RepoPath, JS_SAFE_INTEGER,
};

// The file an earlier version kept the list in.
pub(crate) const LEGACY_USAGE_LIST_FILE: &str = "github-usage-pull-request-list.json";
pub(super) const ROW: &str = "usage_list";
const VERSION: u32 = 1;
// A payload larger than this is refused before it is parsed, and a list that would be larger is not
// saved whole.
pub(super) const MAX_PAYLOAD_BYTES: u64 = 32 * 1024 * 1024;
// How long a saved list is brought up to date by its changes alone before a load reads every pull
// request again: GitHub does not document which edits move updatedAt, so a change that does not
// move it is seen within a day.
const FULL_READ_MAX_AGE_MS: u64 = 24 * 60 * 60 * 1000;

// The payload, and the in-memory copy a lookup or a save loads. Repositories are keyed by GitHub's
// node id.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UsageList {
    version: u32,
    pub(super) login: String,
    repositories: BTreeMap<String, SavedRepository>,
}

// One repository's last read. The pull requests keep the shape the page receives, and are read
// back through the check a GitHub answer passes and into the page's shape, which refuses any key
// outside it.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SavedRepository {
    installation_id: u64,
    name_with_owner: String,
    is_private: bool,
    is_archived: bool,
    has_issues: bool,
    default_branch: Option<String>,
    read_at: String,
    high_water: Option<String>,
    full_read_ms: u64,
    pull_requests: Vec<Value>,
}

fn parse(bytes: &[u8]) -> Result<UsageList, SavedIssue> {
    if bytes.len() as u64 > MAX_PAYLOAD_BYTES {
        return Err(SavedIssue::Corrupt);
    }
    let list: UsageList = serde_json::from_slice(bytes).map_err(|_| SavedIssue::Corrupt)?;
    if well_formed(&list) {
        Ok(list)
    } else {
        Err(SavedIssue::Corrupt)
    }
}

// The login a payload was saved under; None for one this app could not have written.
pub(super) fn payload_login(bytes: &[u8]) -> Option<String> {
    parse(bytes).ok().map(|list| list.login)
}

// The bytes of the legacy file beside `database`, when they are a valid payload.
pub(super) fn legacy_seed(database: &Path) -> Option<Vec<u8>> {
    let file = database.with_file_name(LEGACY_USAGE_LIST_FILE);
    let bytes = read_bounded(&file, MAX_PAYLOAD_BYTES).ok()??;
    payload_login(&bytes).map(|_| bytes)
}

// None when no list is saved.
pub(super) fn load_usage_list(path: &Path) -> Result<Option<UsageList>, SavedIssue> {
    desktop_db::load(path, ROW, MAX_PAYLOAD_BYTES)?
        .map(|bytes| parse(&bytes))
        .transpose()
}

// Two repositories under one name ignoring case would leave a lookup by name two answers.
fn well_formed(list: &UsageList) -> bool {
    let mut names = HashSet::new();
    list.version == VERSION
        && valid_login(&list.login)
        && list.repositories.iter().all(|(id, repository)| {
            repository_node_id(&Value::from(id.as_str())).is_some()
                && names.insert(repository.name_with_owner.to_ascii_lowercase())
                && well_formed_repository(repository)
        })
}

fn well_formed_repository(repository: &SavedRepository) -> bool {
    let mut ids = HashSet::new();
    let mut numbers = HashSet::new();
    (1..=JS_SAFE_INTEGER).contains(&repository.installation_id)
        && RepoPath::new(&repository.name_with_owner).is_some()
        && repository
            .default_branch
            .as_deref()
            .is_none_or(|branch| !branch.is_empty())
        && repository_instant(&Value::from(repository.read_at.as_str())).is_some()
        && repository
            .high_water
            .as_deref()
            .is_none_or(|at| github_instant(&Value::from(at)).is_some())
        && repository.pull_requests.iter().all(|node| {
            UsagePullRequest::deserialize(node).is_ok()
                && read_usage_pull_request(node).is_ok()
                && ids.insert(node["id"].as_str())
                && numbers.insert(node["number"].as_u64())
        })
}

// The list saved for this repository, only under the exact login it was saved under; the name is
// compared ignoring case, as GitHub compares it.
pub(super) fn saved_read(
    list: &UsageList,
    login: &str,
    name_with_owner: &str,
) -> Option<UsagePullRequestRead> {
    if list.login != login {
        return None;
    }
    let (id, saved) = list
        .repositories
        .iter()
        .find(|(_, saved)| saved.name_with_owner.eq_ignore_ascii_case(name_with_owner))?;
    // The nodes passed this check when the list loaded; this reads them into the page's shape.
    let pull_requests = saved
        .pull_requests
        .iter()
        .map(read_usage_pull_request)
        .collect::<Result<_, _>>()
        .ok()?;
    Some(UsagePullRequestRead {
        repository: GithubRepositoryChoice {
            installation_id: saved.installation_id,
            id: id.clone(),
            name_with_owner: saved.name_with_owner.clone(),
            is_private: saved.is_private,
            is_archived: saved.is_archived,
            has_issues: saved.has_issues,
        },
        default_branch: saved.default_branch.clone(),
        read_at: saved.read_at.clone(),
        pull_requests,
    })
}

// The saved list a read may bring up to date by the changes since it alone: saved under this exact
// login for this repository id, installation and exact name, with a high-water mark, and last read
// whole less than a day before `now_ms`, never after it; both are local clock readings. Returns the
// high-water mark, when every pull request was last read, and the pull requests.
pub(super) fn usable_base(
    list: &UsageList,
    login: &str,
    selected: &GithubRepositoryChoice,
    now_ms: u64,
) -> Option<(String, u64, Vec<UsagePullRequest>)> {
    let saved = list.repositories.get(&selected.id)?;
    let recent = now_ms
        .checked_sub(saved.full_read_ms)
        .is_some_and(|age| age < FULL_READ_MAX_AGE_MS);
    if list.login != login
        || saved.installation_id != selected.installation_id
        || saved.name_with_owner != selected.name_with_owner
        || !recent
    {
        return None;
    }
    let high_water = saved.high_water.clone()?;
    let pull_requests = saved
        .pull_requests
        .iter()
        .map(read_usage_pull_request)
        .collect::<Result<_, _>>()
        .ok()?;
    Some((high_water, saved.full_read_ms, pull_requests))
}

// Saves this read into the list as it is now, not as a lookup loaded it. The other repositories
// are kept only under the same login, less one under this repository's name with another id, which
// GitHub no longer has under that name. A database that cannot be read fails the write, so what it
// holds stays; a corrupt list is replaced. Over the size limit only this repository is kept, and
// when it alone is over, nothing is saved and the old list goes: false.
pub(super) fn write_usage_list(
    path: &Path,
    login: &str,
    read: &UsagePullRequestRead,
    high_water: Option<&str>,
    full_read_ms: u64,
) -> Result<bool, SavedIssue> {
    const SERIALISES: &str = "strings, numbers and string-keyed maps serialise";
    let mut fits = true;
    desktop_db::update(path, ROW, MAX_PAYLOAD_BYTES, |saved| {
        let this = &read.repository;
        let mut repositories = saved
            .and_then(|bytes| parse(&bytes).ok())
            .filter(|list| list.login == login)
            .map_or_else(BTreeMap::new, |list| list.repositories);
        repositories.retain(|id, saved| {
            *id == this.id
                || !saved
                    .name_with_owner
                    .eq_ignore_ascii_case(&this.name_with_owner)
        });
        let pull_requests = read
            .pull_requests
            .iter()
            .map(|pull| serde_json::to_value(pull).expect(SERIALISES))
            .collect();
        repositories.insert(
            this.id.clone(),
            SavedRepository {
                installation_id: this.installation_id,
                name_with_owner: this.name_with_owner.clone(),
                is_private: this.is_private,
                is_archived: this.is_archived,
                has_issues: this.has_issues,
                default_branch: read.default_branch.clone(),
                read_at: read.read_at.clone(),
                high_water: high_water.map(str::to_string),
                full_read_ms,
                pull_requests,
            },
        );
        let mut list = UsageList {
            version: VERSION,
            login: login.to_string(),
            repositories,
        };
        let mut bytes = serde_json::to_vec(&list).expect(SERIALISES);
        if bytes.len() as u64 > MAX_PAYLOAD_BYTES {
            list.repositories.retain(|id, _| *id == this.id);
            bytes = serde_json::to_vec(&list).expect(SERIALISES);
        }
        fits = bytes.len() as u64 <= MAX_PAYLOAD_BYTES;
        fits.then_some(bytes)
    })?;
    Ok(fits)
}
