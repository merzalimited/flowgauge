// The App installations a sign-in can reach, and which grants each withholds: the CI and change
// evidence reads need the list and report the accounts that cannot supply them.

use super::{
    classify_status, fatal_repository_error, has_next_page, rest_get, rest_path, valid_login,
    GithubFailure, PullCtx,
};

use serde::Deserialize;
use serde_json::Value;

// One page of the installations read, narrowed on arrival to each account's login and the grants
// the CI and change evidence need; serde drops every other field GitHub sends.
#[derive(Deserialize)]
struct InstallationsPage {
    installations: Vec<Installation>,
}

#[derive(Deserialize)]
pub(super) struct Installation {
    account: InstallationAccount,
    permissions: InstallationPermissions,
}

#[derive(Deserialize)]
struct InstallationAccount {
    login: String,
}

// An absent grant arrives as None.
#[derive(Deserialize)]
pub(super) struct InstallationPermissions {
    pub(super) checks: Option<String>,
    pub(super) actions: Option<String>,
    pub(super) statuses: Option<String>,
    pub(super) deployments: Option<String>,
}

// The page's installations, or None when the answer is not the documented shape or names a
// login GitHub could not have issued.
fn parse_installations(body: Value) -> Option<Vec<Installation>> {
    let page: InstallationsPage = serde_json::from_value(body).ok()?;
    page.installations
        .iter()
        .all(|installation| valid_login(&installation.account.login))
        .then_some(page.installations)
}

// Ten pages of a hundred is more than any sign-in plausibly reaches, and a Link that still says
// there is more after the tenth would otherwise ask without end.
pub(super) const INSTALLATIONS_PAGE_CAP: u32 = 10;

// Every page of the installations this sign-in can reach, or the kind of failure that left the
// list unread. The inner failure costs only the evidence that needed the list; the outer one, a
// dead credential or a stopped load (the guard), fails the whole read.
pub(super) async fn read_installations(
    ctx: &PullCtx<'_>,
) -> Result<Result<Vec<Installation>, String>, GithubFailure> {
    let mut read = Vec::new();
    for page in 1..=INSTALLATIONS_PAGE_CAP {
        let path = rest_path::installations(page);
        let (status, headers, body) = match rest_get(ctx, &path).await {
            Ok(answer) => answer,
            Err(failure) if !fatal_repository_error(failure) && ctx.repository_stop().is_some() => {
                return Ok(Err("repository-budget-stopped".into()))
            }
            Err(GithubFailure::NetworkError) => {
                return Ok(Err(GithubFailure::NetworkError.to_string()))
            }
            Err(failure) => return Err(failure),
        };
        match classify_status(status, &headers) {
            Ok(()) => {}
            Err(GithubFailure::AuthRevoked) => return Err(GithubFailure::AuthRevoked),
            Err(failure) => return Ok(Err(failure.to_string())),
        }
        let Some(installations) = parse_installations(body) else {
            return Ok(Err("bad-json".into()));
        };
        read.extend(installations);
        if !has_next_page(&headers) {
            return Ok(Ok(read));
        }
    }
    Ok(Err("capped".into()))
}

// The accounts whose installation withholds one grant, sorted: a grant is held at read or write.
pub(super) fn lacking(
    installations: &[Installation],
    grant: fn(&InstallationPermissions) -> &Option<String>,
) -> Vec<String> {
    let mut logins: Vec<String> = installations
        .iter()
        .filter(|installation| {
            !matches!(
                grant(&installation.permissions).as_deref(),
                Some("read" | "write")
            )
        })
        .map(|installation| installation.account.login.clone())
        .collect();
    logins.sort();
    logins
}
