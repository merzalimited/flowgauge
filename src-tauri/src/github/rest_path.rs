// Every REST read's path. `rest_get` takes a `RestPath`, and only this module's builders make
// one, so a path they do not shape cannot reach a request.

use super::{valid_login, Sha, MAX_REPO_NAME_LEN};

const INSTALLATIONS_PATH: &str = "/user/installations";
const REPOS_PATH: &str = "/repos";
const RATE_LIMIT_PATH: &str = "/rate_limit";

pub(super) struct RestPath(String);

impl std::fmt::Display for RestPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

pub(super) fn rate_limit() -> RestPath {
    RestPath(RATE_LIMIT_PATH.to_string())
}

pub(super) fn installations(page: u32) -> RestPath {
    RestPath(format!("{INSTALLATIONS_PATH}?per_page=100&page={page}"))
}

pub(super) fn installation_repositories(installation_id: u64, page: u32) -> RestPath {
    RestPath(format!(
        "{INSTALLATIONS_PATH}/{installation_id}/repositories?per_page=100&page={page}"
    ))
}

// A repository's metadata, CI evidence and change evidence paths. Its owner is checked once,
// here, as a GitHub login and its name GitHub's repository-name characters, never `.` or
// `..`. A pull request number is an integer, a commit a `Sha`, and a branch one
// percent-encoded query value.
pub(super) struct RepoPath(String);

impl RepoPath {
    pub(super) fn new(name_with_owner: &str) -> Option<Self> {
        let (owner, name) = name_with_owner.split_once('/')?;
        let name_ok = (1..=MAX_REPO_NAME_LEN).contains(&name.len())
            && name != "."
            && name != ".."
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
        (valid_login(owner) && name_ok).then(|| Self(format!("{REPOS_PATH}/{owner}/{name}")))
    }

    pub(super) fn metadata(&self) -> RestPath {
        RestPath(self.0.clone())
    }

    // One page of the branch's workflow runs, created no later than `created_by` when named.
    pub(super) fn runs(&self, branch: &str, created_by: Option<&str>, page: u32) -> RestPath {
        let created = created_by.map_or(String::new(), |at| {
            format!("&created=*..{}", query_value(at))
        });
        RestPath(format!(
            "{}/actions/runs?branch={}{created}&per_page=100&page={page}",
            self.0,
            query_value(branch)
        ))
    }

    pub(super) fn pull_commits(&self, number: u64, page: u32) -> RestPath {
        RestPath(format!(
            "{}/pulls/{number}/commits?per_page=100&page={page}",
            self.0
        ))
    }

    pub(super) fn check_runs(&self, sha: Sha, page: u32) -> RestPath {
        RestPath(format!(
            "{}/commits/{}/check-runs?filter=all&per_page=100&page={page}",
            self.0, sha.0
        ))
    }

    pub(super) fn statuses(&self, sha: Sha, page: u32) -> RestPath {
        RestPath(format!(
            "{}/commits/{}/statuses?per_page=100&page={page}",
            self.0, sha.0
        ))
    }

    // One page of the repository's deployments, newest first.
    pub(super) fn deployments(&self, page: u32) -> RestPath {
        RestPath(format!("{}/deployments?per_page=100&page={page}", self.0))
    }

    // One page of the repository's closed pull requests, newest created first.
    pub(super) fn closed_pulls(&self, page: u32) -> RestPath {
        RestPath(format!(
            "{}/pulls?state=closed&sort=created&direction=desc&per_page=100&page={page}",
            self.0
        ))
    }
}

// One query-string value, percent-encoded whole: only RFC 3986's unreserved characters pass, so
// a branch name cannot add a parameter, end the query, or reach the path.
fn query_value(raw: &str) -> String {
    raw.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                char::from(b).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}
