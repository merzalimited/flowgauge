use super::*;

#[test]
fn valid_site_accepts_only_a_real_single_label_tenant() {
    // Accepted: a single lowercase/digit/dash slug on the exact apex.
    for ok in [
        "team.atlassian.net",
        "a.atlassian.net",
        "team-1.atlassian.net",
        "abc123.atlassian.net",
    ] {
        assert!(valid_site(ok), "should accept {ok}");
    }
    // Rejected: SSRF / scope-escape shapes the Basic credential must never be sent to.
    for bad in [
        "",                            // empty
        "atlassian.net",               // no slug
        ".atlassian.net",              // empty slug
        "a.b.atlassian.net",           // extra label (subdomain injection)
        "Team.atlassian.net",          // uppercase (host is case-folded; reject to stay strict)
        "https://team.atlassian.net",  // scheme smuggled in
        "team.atlassian.net/rest",     // path appended (doesn't end with the apex)
        "team.atlassian.net.evil.com", // suffix spoof
        "team@evil.atlassian.net",     // userinfo '@'
        "evil.com",                    // wrong host
    ] {
        assert!(!valid_site(bad), "should reject {bad}");
    }
}

#[test]
fn valid_project_accepts_alnum_underscore_rejects_injection() {
    // Accepted: the ASCII-alphanumeric/underscore charset Jira keys use.
    for ok in ["FS", "fs", "ABC123", "a_b", "PROJ_1"] {
        assert!(valid_project(ok), "should accept {ok}");
    }
    // Rejected: empty + any char that could smuggle a path/query/JQL fragment.
    for bad in ["", "a-b", "a b", "a/b", "a.b", "proj;DROP", "a&b", "../x"] {
        assert!(!valid_project(bad), "should reject {bad}");
    }
}

#[test]
fn valid_issue_key_accepts_canonical_keys_rejects_path_injection() {
    // Accepted: canonical PROJECT-123 shapes (project part starts with a letter).
    for ok in ["FS-1", "ABC-123", "fs-12", "PROJ_1-5", "A1-9"] {
        assert!(valid_issue_key(ok), "should accept {ok}");
    }
    // Rejected: empty/partial + anything that could smuggle a path/query segment into the
    // changelog URL (slash, dot-traversal, space, leading digit, multi-dash, trailing junk).
    for bad in [
        "",
        "ABC",
        "ABC-",
        "-1",
        "ABC-1.2",
        "ABC/../x",
        "ABC-1/secret",
        "ABC-1/changelog",
        "../x",
        "A B-1",
        "ABC-1 ",
        "1ABC-2",
        "AB-CD-1",
    ] {
        assert!(!valid_issue_key(bad), "should reject {bad}");
    }
}

#[test]
fn valid_cloudid_accepts_uuid_rejects_injection() {
    assert!(valid_cloudid("1324a887-8877-4dc0-a8e4-abc123def456"));
    for bad in [
        "",
        "not-a-uuid",
        "../../etc",
        "1324a887/8877",
        "1324A887-8877-4DC0-A8E4-ABC123DEF456", // uppercase variant — reject to stay strict
        "1324a887-8877-4dc0-a8e4-abc123def4567", // wrong-length variant (13 in the last group)
    ] {
        assert!(!valid_cloudid(bad), "should reject {bad}");
    }
}

#[test]
fn valid_field_id_accepts_customfield_ids_only() {
    for ok in ["customfield_10021", "customfield_10300", "customfield_1"] {
        assert!(valid_field_id(ok), "should accept {ok}");
    }
    for bad in [
        "",
        "customfield_",
        "customfield_abc",
        "summary",
        "customfield_10a",
        "../x",
    ] {
        assert!(!valid_field_id(bad), "should reject {bad}");
    }
}
