use super::resolve_jira_build_config;
use std::ffi::OsString;

const CUSTOM_RELAY: &str = "https://relay.example.invalid/jira";
const CUSTOM_CLIENT_ID: &str = "fork-test-id";
const CUSTOM_SCOPE: &str = "5c7c9eff3a4c7bcc463024fe78b8882e4ffb84fe6f4c9ad8c5b83d682d6a7e83";
const RELAY_SETTING: &str = "FLOWGAUGE_JIRA_RELAY_URL";
const CLIENT_ID_SETTING: &str = "FLOWGAUGE_JIRA_CLIENT_ID";

#[test]
fn jira_build_without_settings_has_no_relay_or_client_id() {
    let config = resolve_jira_build_config(None, None).expect("unconfigured build");
    assert_eq!(config.relay_url, "");
    assert_eq!(config.client_id, "");
    assert_eq!(config.credential_scope, "unconfigured");
}

// Shipped apps saved their sign-ins under the empty scope, so any other scope would orphan them.
#[test]
fn jira_build_keeps_the_official_pair_on_the_original_credential_entry() {
    let config = resolve_jira_build_config(
        Some("https://flowgauge-oauth.zain-gulel.workers.dev".into()),
        Some("XTuEr2AywnFYoJj2ixf8syDqPPty1Rny".into()),
    )
    .expect("official pair");
    assert_eq!(config.credential_scope, "");
}

#[test]
fn jira_build_uses_a_complete_custom_pair() {
    for relay_url in [CUSTOM_RELAY, "https://RELAY.example.invalid:443/jira"] {
        let config =
            resolve_jira_build_config(Some(relay_url.into()), Some(CUSTOM_CLIENT_ID.into()))
                .expect("complete custom pair");
        assert_eq!(config.relay_url, CUSTOM_RELAY);
        assert_eq!(config.client_id, CUSTOM_CLIENT_ID);
        assert_eq!(config.credential_scope, CUSTOM_SCOPE);
    }

    for (relay_url, client_id) in [
        ("https://relay.example.invalid/other", CUSTOM_CLIENT_ID),
        (CUSTOM_RELAY, "other-fork-id"),
    ] {
        let config = resolve_jira_build_config(Some(relay_url.into()), Some(client_id.into()))
            .expect("complete custom pair");
        assert_eq!(config.relay_url, relay_url);
        assert_eq!(config.client_id, client_id);
        assert_ne!(config.credential_scope, CUSTOM_SCOPE);
    }
}

#[test]
fn jira_build_rejects_partial_pair() {
    for (relay_url, client_id, missing) in [
        (Some(CUSTOM_RELAY.into()), None, CLIENT_ID_SETTING),
        (None, Some(CUSTOM_CLIENT_ID.into()), RELAY_SETTING),
    ] {
        assert_rejected(relay_url, client_id, missing, "set together");
    }
}

#[test]
fn jira_build_rejects_invalid_relay() {
    for (relay_url, defect) in [
        ("", "empty"),
        ("http://relay.example.invalid/jira", "HTTPS"),
        ("https:///relay.example.invalid/jira", "authority"),
        ("https://:443/jira", "valid HTTPS URL"),
        ("https://relay.example.invalid/jira?fork=value", "query"),
        ("https://relay.example.invalid/jira#fork", "fragment"),
        (r"https://relay.example.invalid/jira\fork", "backslash"),
        ("https://relay.example.invalid/jira fork", "whitespace"),
        ("https://relay.example.invalid/jira\u{7f}fork", "control"),
    ] {
        assert_rejected(
            Some(relay_url.into()),
            Some(CUSTOM_CLIENT_ID.into()),
            RELAY_SETTING,
            defect,
        );
    }

    let password = "synthetic-password-for-jira-build";
    let diagnostic = assert_rejected(
        Some(format!("https://fork-user:{password}@relay.example.invalid/jira").into()),
        Some(CUSTOM_CLIENT_ID.into()),
        RELAY_SETTING,
        "credentials",
    );
    assert!(
        !diagnostic.contains(password),
        "Jira relay diagnostic echoed the password"
    );

    #[cfg(any(unix, windows))]
    assert_rejected(
        Some(non_unicode()),
        Some(CUSTOM_CLIENT_ID.into()),
        RELAY_SETTING,
        "Unicode",
    );
}

#[test]
fn jira_build_rejects_invalid_client_id() {
    for client_id in ["", "fork test-id", "fork\ntest-id", "förk-test-id"] {
        assert_rejected(
            Some(CUSTOM_RELAY.into()),
            Some(client_id.into()),
            CLIENT_ID_SETTING,
            "printable ASCII",
        );
    }

    #[cfg(any(unix, windows))]
    assert_rejected(
        Some(CUSTOM_RELAY.into()),
        Some(non_unicode()),
        CLIENT_ID_SETTING,
        "Unicode",
    );
}

fn assert_rejected(
    relay_url: Option<OsString>,
    client_id: Option<OsString>,
    setting: &str,
    defect: &str,
) -> String {
    let Err(diagnostic) = resolve_jira_build_config(relay_url.clone(), client_id.clone()) else {
        panic!("{setting} should be rejected with a {defect:?} diagnostic");
    };
    assert!(
        diagnostic.contains(setting) && diagnostic.contains(defect),
        "expected {setting} and {defect:?}, got {diagnostic:?}"
    );
    for input in [relay_url, client_id].into_iter().flatten() {
        if let Some(text) = input.to_str().filter(|text| !text.is_empty()) {
            assert!(
                !diagnostic.contains(text),
                "{setting} diagnostic echoed an input"
            );
        }
    }
    diagnostic
}

#[cfg(unix)]
fn non_unicode() -> OsString {
    use std::os::unix::ffi::OsStringExt;
    OsString::from_vec(vec![0xff])
}

#[cfg(windows)]
fn non_unicode() -> OsString {
    use std::os::windows::ffi::OsStringExt;
    OsString::from_wide(&[0xd800])
}
