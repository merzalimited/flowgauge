use sha2::{Digest, Sha256};
use std::ffi::OsString;
use url::Url;

#[cfg(test)]
#[path = "jira_build_config/tests.rs"]
mod tests;

pub const RELAY_SETTING: &str = "FLOWGAUGE_JIRA_RELAY_URL";
pub const CLIENT_ID_SETTING: &str = "FLOWGAUGE_JIRA_CLIENT_ID";

// The digest of the official pair, whose builds keep the empty scope shipped sign-ins are saved
// under. A digest recognises the pair without giving any build a relay to fall back on.
const OFFICIAL_PAIR_SHA256: &str =
    "0f323dbcb3a27368785d7fe2c3421771d7825ab63004af269078a5c7c5e182ea";

// An empty client ID means the build has no browser sign-in.
pub struct JiraBuildConfig {
    pub relay_url: String,
    pub client_id: String,
    pub credential_scope: String,
}

pub fn resolve_jira_build_config(
    relay_url: Option<OsString>,
    client_id: Option<OsString>,
) -> Result<JiraBuildConfig, String> {
    let (relay_url, client_id) = match (relay_url, client_id) {
        (None, None) => {
            return Ok(JiraBuildConfig {
                relay_url: String::new(),
                client_id: String::new(),
                credential_scope: "unconfigured".into(),
            });
        }
        (Some(relay_url), Some(client_id)) => (relay_url, client_id),
        (relay_url, _) => {
            let missing = if relay_url.is_none() {
                RELAY_SETTING
            } else {
                CLIENT_ID_SETTING
            };
            return Err(format!(
                "{missing} is missing. {RELAY_SETTING} and {CLIENT_ID_SETTING} must be set together."
            ));
        }
    };

    let relay_url =
        canonical_relay_url(relay_url).map_err(|defect| format!("{RELAY_SETTING} {defect}"))?;
    let client_id = client_id
        .into_string()
        .map_err(|_| format!("{CLIENT_ID_SETTING} must be valid Unicode."))?;
    if client_id.is_empty() || !client_id.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(format!(
            "{CLIENT_ID_SETTING} must contain one or more printable ASCII characters with no spaces."
        ));
    }

    let mut scope = Sha256::new();
    scope.update(relay_url.as_bytes());
    scope.update([0]);
    scope.update(client_id.as_bytes());
    let digest = format!("{:x}", scope.finalize());
    Ok(JiraBuildConfig {
        relay_url,
        client_id,
        credential_scope: if digest == OFFICIAL_PAIR_SHA256 {
            String::new()
        } else {
            digest
        },
    })
}

fn canonical_relay_url(relay_url: OsString) -> Result<String, &'static str> {
    let value = relay_url
        .into_string()
        .map_err(|_| "must be valid Unicode.")?;
    if value.is_empty() {
        return Err("must not be empty.");
    }
    if value.chars().any(char::is_control) {
        return Err("must not contain control characters.");
    }
    if value.chars().any(char::is_whitespace) {
        return Err("must not contain whitespace.");
    }
    if value.contains('\\') {
        return Err("must not contain a backslash.");
    }

    let Some((_, remainder)) = value
        .split_once(':')
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("https"))
    else {
        return Err("must use HTTPS.");
    };
    let Some(authority) = remainder
        .strip_prefix("//")
        .and_then(|rest| rest.split(['/', '?', '#']).next())
        .filter(|authority| !authority.is_empty())
    else {
        return Err("must have an explicit nonempty authority.");
    };
    // URL parsing can discard an empty username, so inspect the raw authority.
    if authority.contains('@') {
        return Err("must not contain credentials.");
    }

    let relay_url = Url::parse(&value).map_err(|_| "must be a valid HTTPS URL.")?;
    if relay_url.query().is_some() {
        return Err("must not contain a query.");
    }
    if relay_url.fragment().is_some() {
        return Err("must not contain a fragment.");
    }
    Ok(relay_url.into())
}
