// ^[a-z0-9-]+\.atlassian\.net$, host-only — rejects any scheme/path/@/extra label.
pub(crate) fn valid_site(site: &str) -> bool {
    match site.strip_suffix(".atlassian.net") {
        Some(slug) => {
            !slug.is_empty()
                && !slug.contains('.')
                && slug
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        }
        None => false,
    }
}

// A cloudid is a canonical UUID (8-4-4-4-12 lowercase hex groups). Interpolated into oauth_base's
// URL, so accept ONLY that shape — mirrors valid_site's defense-in-depth intent (host is
// case-folded; reject uppercase to stay strict), barring a path/`..` segment from being smuggled
// through as a "cloudid".
pub(crate) fn valid_cloudid(cloudid: &str) -> bool {
    let groups: Vec<&str> = cloudid.split('-').collect();
    groups.len() == 5
        && groups.iter().zip([8, 4, 4, 4, 12]).all(|(g, len)| {
            g.len() == len
                && g.chars()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        })
}

// A project key is interpolated into JQL + the /project/{key}/statuses path, so restrict
// it to the ASCII-alphanumeric/underscore charset Jira keys use — it can't then smuggle a
// path/query/JQL fragment. A predicate mirroring valid_site, shared by jira_fetch and
// jira_board_config so the two entry points can't drift on what they accept.
pub(super) fn valid_project(project: &str) -> bool {
    !project.is_empty()
        && project
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
}

// The Flagged field is always a custom field, so its id is `customfield_<digits>`. The JS resolves
// it by NAME from /field (the id is tenant-specific) and passes it in; validate the shape before it
// goes into the `fields` query so a malformed value falls back to the common default rather than
// requesting a junk field. Empty/invalid → caller substitutes FLAG_FIELD_ID.
pub(super) fn valid_field_id(id: &str) -> bool {
    id.strip_prefix("customfield_")
        .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

// A Jira issue key is PROJECTKEY-NUMBER: an ASCII alphanumeric/underscore project part starting
// with a letter, a single '-', then digits. The server-returned key is interpolated into the
// changelog URL path, so validate it (defense-in-depth, mirroring valid_site/valid_project)
// before a hostile/compromised tenant can smuggle a '/' or '..' segment to redraw the path on
// the connected host. Split on the FINAL '-' (Atlassian's IssueKey contract).
pub(super) fn valid_issue_key(key: &str) -> bool {
    let Some(dash) = key.rfind('-') else {
        return false;
    };
    let (project, num) = (&key[..dash], &key[dash + 1..]);
    let mut pc = project.chars();
    let project_ok = match pc.next() {
        Some(c) => c.is_ascii_alphabetic() && pc.all(|c| c.is_ascii_alphanumeric() || c == '_'),
        None => false,
    };
    project_ok && !num.is_empty() && num.chars().all(|c| c.is_ascii_digit())
}

#[cfg(test)]
mod tests;
