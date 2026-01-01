use super::*;
use crate::json_lines::json_line;
use crate::test_support::TempDir;
use crate::usage::test_support::{
    counts, git_origin, path_text, read_session, regenerate_into, row, slashed, store_text,
    turn_line, write,
};
use serde_json::{json, Value};

fn resolution(row: &UsageRow) -> (Option<&str>, RepositoryRule) {
    (row.repository.as_deref(), row.repository_rule)
}

#[test]
fn resolves_remote_from_git_config() {
    let tmp = TempDir::new("remote");
    let home = tmp.home();
    git_origin(
        &home.join("work/tokenrepo"),
        "https://x-access-token:SENTINEL-SECRET@github.com/o/r.git",
    );
    // origin is not the first remote, and the session ran two folders below the repository.
    write(
        &home.join("work/tool/.git/config"),
        "[remote \"upstream\"]\n\turl = git@github.com:up/stream.git\n[Remote \"origin\"]\n\turl = ssh://git@gitlab.example.com:2222/team/tool.git\n",
    );
    fs::create_dir_all(home.join("work/tool/src/deep")).unwrap();
    let usage = read_session(
        &home,
        &[
            turn_line(
                "req_token",
                &path_text(&home.join("work/tokenrepo")),
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:00:00.000Z",
            ),
            turn_line(
                "req_nested",
                &path_text(&home.join("work/tool/src/deep")),
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:01:00.000Z",
            ),
        ],
        &[],
    );
    assert_eq!(
        resolution(row(&usage, "req_token")),
        (Some("github.com/o/r"), RepositoryRule::Remote)
    );
    assert_eq!(
        resolution(row(&usage, "req_nested")),
        (Some("gitlab.example.com/team/tool"), RepositoryRule::Remote)
    );
}

#[test]
fn resolves_worktree_gitdir() {
    let tmp = TempDir::new("worktree");
    let home = tmp.home();
    git_origin(
        &home.join("flowgauge"),
        "https://github.com/acme/flowgauge.git",
    );
    write(
        &home.join("flowgauge/.git/worktrees/job-7/commondir"),
        "../..\n",
    );
    // Git keeps no config in a worktree's private folder; this decoy proves the lookup follows
    // commondir to the shared folder instead of stopping at the private one.
    write(
        &home.join("flowgauge/.git/worktrees/job-7/config"),
        "[remote \"origin\"]\n\turl = https://github.com/decoy/wrong.git\n",
    );
    // A relative gitdir resolves against the folder holding the `.git` file.
    write(
        &home.join("elsewhere/job-7/.git"),
        "gitdir: ../../flowgauge/.git/worktrees/job-7\n",
    );
    let usage = read_session(
        &home,
        &[turn_line(
            "req_worktree",
            &path_text(&home.join("elsewhere/job-7")),
            "claude-opus-5",
            json!(1),
            "2026-05-01T09:00:00.000Z",
        )],
        &[],
    );
    assert_eq!(
        resolution(row(&usage, "req_worktree")),
        (Some("github.com/acme/flowgauge"), RepositoryRule::Remote)
    );
}

// One Turn per case, in a session at `home`; each row's resolution is checked against its case.
fn assert_resolutions(
    home: &Path,
    known_remotes: &[(String, String)],
    cases: &[(&str, (Option<&str>, RepositoryRule))],
) {
    let lines: Vec<String> = cases
        .iter()
        .enumerate()
        .map(|(i, (cwd, _))| {
            turn_line(
                &format!("req_{i}"),
                cwd,
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:00:00.000Z",
            )
        })
        .collect();
    let usage = read_session(home, &lines, known_remotes);
    for (i, (cwd, expected)) in cases.iter().enumerate() {
        assert_eq!(
            resolution(row(&usage, &format!("req_{i}"))),
            *expected,
            "{cwd}"
        );
    }
}

#[test]
fn deleted_worktree_resolves_through_its_existing_repository() {
    let tmp = TempDir::new("gone-worktree");
    let home = tmp.home();
    let sample = home.join("Projects/example-org/sample-tool");
    git_origin(&sample, "https://github.com/example-org/sample-tool.git");
    let sibling = sample.join("worktrees/issue-6");
    git_origin(&sibling, "https://github.com/me/issue-six.git");
    let known_remotes = [(
        "/Users/a/.codex/worktrees/0001/sample-tool".to_string(),
        "github.com/example-user/sample-tool".to_string(),
    )];
    let sample_remote = (
        Some("github.com/example-org/sample-tool"),
        RepositoryRule::Remote,
    );
    let cases = [
        (
            path_text(&sample.join(".claude/worktrees/job-21")),
            sample_remote,
        ),
        (
            path_text(&sample.join(".claude/worktrees/job-21/src-tauri/src")),
            sample_remote,
        ),
        (path_text(&sample.join("jobs/12")), sample_remote),
        (path_text(&sample.join("worktrees/issue-5")), sample_remote),
        (path_text(&sample.join("docs/gone")), sample_remote),
        (
            path_text(&sibling.join("src")),
            (Some("github.com/me/issue-six"), RepositoryRule::Remote),
        ),
    ];
    let cases: Vec<(&str, _)> = cases
        .iter()
        .map(|(cwd, expected)| (cwd.as_str(), *expected))
        .collect();
    assert_resolutions(&home, &known_remotes, &cases);
}

#[test]
fn dotfiles_at_home_never_claims_a_deleted_project_folder() {
    let tmp = TempDir::new("gone-dotfiles");
    let home = tmp.home();
    git_origin(&home, "https://github.com/me/dotfiles.git");
    fs::create_dir_all(home.join("Projects")).unwrap();
    let home_name = home.file_name().unwrap().to_str().unwrap();
    let dotfiles = (Some("github.com/me/dotfiles"), RepositoryRule::Remote);
    let unattributed = (None, RepositoryRule::Unattributed);
    let cases = [
        (path_text(&home), dotfiles),
        (path_text(&home.join("Projects")), dotfiles),
        (path_text(&home.join("Projects/gone-app")), unattributed),
        (
            path_text(&home.join("Projects/gone-app/.claude/worktrees/job-1")),
            unattributed,
        ),
        (
            path_text(&home.join("Projects").join(home_name)),
            unattributed,
        ),
    ];
    let cases: Vec<(&str, _)> = cases
        .iter()
        .map(|(cwd, expected)| (cwd.as_str(), *expected))
        .collect();
    assert_resolutions(&home, &[], &cases);
}

#[test]
fn deleted_job_in_a_hub_worktrees_folder_is_not_the_hub() {
    let tmp = TempDir::new("gone-hub");
    let home = tmp.home();
    git_origin(&home.join("hub"), "https://github.com/me/hub.git");
    fs::create_dir_all(home.join("hub/worktrees/project")).unwrap();
    let unattributed = (None, RepositoryRule::Unattributed);
    let cases = [
        (
            path_text(&home.join("hub")),
            (Some("github.com/me/hub"), RepositoryRule::Remote),
        ),
        (
            path_text(&home.join("hub/worktrees/project/job-3")),
            unattributed,
        ),
        (
            path_text(&home.join("hub/worktrees/project/job-3/.claude/worktrees/agent-1")),
            unattributed,
        ),
        (
            path_text(&home.join("hub/worktrees/removed/job-4")),
            unattributed,
        ),
    ];
    let cases: Vec<(&str, _)> = cases
        .iter()
        .map(|(cwd, expected)| (cwd.as_str(), *expected))
        .collect();
    assert_resolutions(&home, &[], &cases);
}

#[test]
fn deleted_codex_worktree_is_not_the_repository_above_it() {
    let tmp = TempDir::new("gone-codex");
    let home = tmp.home();
    git_origin(&home.join("proj"), "https://github.com/me/proj.git");
    fs::create_dir_all(home.join("proj/.codex/worktrees/0001")).unwrap();
    let unattributed = (None, RepositoryRule::Unattributed);
    let cases = [
        (
            path_text(&home.join("proj")),
            (Some("github.com/me/proj"), RepositoryRule::Remote),
        ),
        (
            path_text(&home.join("proj/.codex/worktrees/0001/app/src")),
            unattributed,
        ),
        (
            path_text(&home.join("proj/.codex/worktrees/0002/app")),
            unattributed,
        ),
    ];
    let cases: Vec<(&str, _)> = cases
        .iter()
        .map(|(cwd, expected)| (cwd.as_str(), *expected))
        .collect();
    assert_resolutions(&home, &[], &cases);
}

#[test]
fn heuristic_prefers_the_longest_existing_folder_and_refuses_shared_names() {
    let tmp = TempDir::new("heuristic");
    let home = tmp.home();
    let elsewhere = tmp.0.join("elsewhere");
    fs::create_dir_all(elsewhere.join("outer/inner")).unwrap();
    fs::create_dir_all(elsewhere.join("shared")).unwrap();
    // Known remotes come from the usage file, which writes a working directory with forward slashes.
    let outer = slashed(&path_text(&elsewhere.join("outer")));
    let inner = slashed(&path_text(&elsewhere.join("outer/inner")));
    let obsolete = slashed(&path_text(&elsewhere.join("outer/inner/obsolete")));
    let shared = slashed(&path_text(&elsewhere.join("shared")));
    let known_remotes = [
        (outer.as_str(), "github.com/o/outer"),
        (inner.as_str(), "github.com/o/inner"),
        (obsolete.as_str(), "github.com/o/obsolete"),
        (shared.as_str(), "github.com/o/one"),
        (shared.as_str(), "github.com/o/two"),
        ("/Users/b/flowgauge", "github.com/b/flowgauge"),
        ("/Users/a/flowgauge", "github.com/a/flowgauge"),
        ("/Users/a/misc", "github.com/a/misc"),
        (
            "/Users/t/sample-tool",
            "github.com/example-user/sample-tool",
        ),
        ("/Users/t/sample-tool", "github.com/example-org/sample-tool"),
        ("/Users/h/docs", "github.com/h/docs"),
        ("/Users/d/team/.claude/worktrees/job-1", "github.com/d/team"),
        (
            "/Users/c/.codex/worktrees/0003/codexapp",
            "github.com/c/codexapp",
        ),
        (
            "/Users/c2/.codex/worktrees/0004/otherapp",
            "github.com/c2/otherapp",
        ),
        ("/Users/e/hub/worktrees/hubapp/job-2", "github.com/e/hubapp"),
        ("/Users/f/numbered/jobs/4", "github.com/f/numbered"),
        ("/Users/g/flat/worktrees/issue-1", "github.com/g/flat"),
    ]
    .map(|(folder, repository)| (folder.to_string(), repository.to_string()));
    let heuristic = |repository| (Some(repository), RepositoryRule::Heuristic);
    let unattributed = (None, RepositoryRule::Unattributed);
    let cases = [
        (
            path_text(&elsewhere.join("outer/inner/obsolete/sub")),
            heuristic("github.com/o/inner"),
        ),
        ("/Users/z/misc".to_string(), heuristic("github.com/a/misc")),
        (
            "/gone/team/.claude/worktrees/job-77/docs/jobs/12".to_string(),
            heuristic("github.com/d/team"),
        ),
        (
            "/gone/x/.codex/worktrees/0009/codexapp/src".to_string(),
            heuristic("github.com/c/codexapp"),
        ),
        (
            "/gone/y/worktrees/hubapp/job-5/src".to_string(),
            heuristic("github.com/e/hubapp"),
        ),
        (
            "/gone/numbered/jobs/9/lib".to_string(),
            heuristic("github.com/f/numbered"),
        ),
        (
            "/gone/flat/worktrees/issue-3/lib".to_string(),
            heuristic("github.com/g/flat"),
        ),
        (path_text(&elsewhere.join("shared/sub")), unattributed),
        (
            path_text(&home.join("flowgauge/.claude/worktrees/job-9")),
            unattributed,
        ),
        (
            "/Users/t/sample-tool/.claude/worktrees/job-1".to_string(),
            unattributed,
        ),
    ];
    let cases: Vec<(&str, _)> = cases
        .iter()
        .map(|(cwd, expected)| (cwd.as_str(), *expected))
        .collect();
    assert_resolutions(&home, &known_remotes, &cases);
    let windows = read_session(
        &home,
        &[
            turn_line(
                "req_windows",
                "C:\\Users\\dev\\flowgauge",
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:01:00.000Z",
            ),
            turn_line(
                "req_windows_worktree",
                "C:\\Users\\dev\\flowgauge\\.claude\\worktrees\\job-9",
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:02:00.000Z",
            ),
        ],
        &known_remotes,
    );
    for (id, stored) in [
        ("req_windows", "C:/Users/dev/flowgauge"),
        (
            "req_windows_worktree",
            "C:/Users/dev/flowgauge/.claude/worktrees/job-9",
        ),
    ] {
        let row = row(&windows, id);
        assert_eq!(row.working_directory, stored);
        assert_eq!(resolution(row), unattributed, "{id}");
    }
}

#[test]
fn unattributed_keeps_row() {
    let tmp = TempDir::new("unattributed");
    let home = tmp.home();
    fs::create_dir_all(home.join("scratch")).unwrap();
    write(
        &home.join("no-origin/.git/config"),
        "[core]\n\tbare = false\n",
    );
    // A repository outside the home folder: the walk never reaches it.
    git_origin(&tmp.0.join("outside"), "https://github.com/o/outside.git");
    let directories = [
        path_text(&home.join("scratch")),
        path_text(&home.join("no-origin")),
        path_text(&tmp.0.join("outside")),
    ];
    let lines: Vec<String> = directories
        .iter()
        .enumerate()
        .map(|(i, cwd)| {
            turn_line(
                &format!("req_{i}"),
                cwd,
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:00:00.000Z",
            )
        })
        .collect();
    let known_remotes = [(
        "/Users/a/flowgauge".to_string(),
        "github.com/a/flowgauge".to_string(),
    )];
    let usage = read_session(&home, &lines, &known_remotes);
    assert_eq!(usage.rows.len(), 3);
    for (i, cwd) in directories.iter().enumerate() {
        let row = row(&usage, &format!("req_{i}"));
        assert_eq!(
            resolution(row),
            (None, RepositoryRule::Unattributed),
            "{cwd}"
        );
        assert_eq!(row.working_directory, slashed(cwd));
        assert_eq!(row.branch.as_deref(), Some("main"));
    }
}

// A repository outside the home folder, reached by a working directory that is spelled under
// home, must stay unread; the in-home repository beside it still resolves.
fn assert_walk_stays_home(tmp: &TempDir, home: &Path, escaping_cwd: &str) {
    git_origin(
        &tmp.0.join("outside/repo"),
        "https://github.com/outsider/escaped-walk.git",
    );
    git_origin(&home.join("inside"), "https://github.com/a/inside.git");
    let directories = [escaping_cwd, &path_text(&home.join("a/../inside"))];
    let lines: Vec<String> = directories
        .iter()
        .enumerate()
        .map(|(i, cwd)| {
            turn_line(
                &format!("req_{i}"),
                cwd,
                "claude-opus-5",
                json!(1),
                "2026-05-01T09:00:00.000Z",
            )
        })
        .collect();
    let usage = read_session(home, &lines, &[]);
    let escaping = row(&usage, "req_0");
    assert_eq!(resolution(escaping), (None, RepositoryRule::Unattributed));
    assert_eq!(escaping.working_directory, slashed(escaping_cwd));
    assert_eq!(
        resolution(row(&usage, "req_1")),
        (Some("github.com/a/inside"), RepositoryRule::Remote)
    );
    assert!(!json_line(&usage.rows).contains("escaped-walk"));
}

#[test]
fn walk_stays_home_through_parent_components() {
    let tmp = TempDir::new("dotdot");
    let home = tmp.home();
    fs::create_dir_all(home.join("a")).unwrap();
    let cwd = path_text(&home.join("a/../../outside/repo"));
    assert_walk_stays_home(&tmp, &home, &cwd);
}

#[cfg(unix)]
#[test]
fn walk_stays_home_through_symlink() {
    let tmp = TempDir::new("symlink");
    let home = tmp.home();
    fs::create_dir_all(home.join("a")).unwrap();
    std::os::unix::fs::symlink(tmp.0.join("outside/repo"), home.join("linked")).unwrap();
    let cwd = path_text(&home.join("linked"));
    assert_walk_stays_home(&tmp, &home, &cwd);
}

#[test]
fn gone_folder_walk_stays_home_through_parent_components() {
    let tmp = TempDir::new("gone-dotdot");
    let home = tmp.home();
    fs::create_dir_all(home.join("a")).unwrap();
    let cwd = path_text(&home.join("a/../../outside/repo/gone"));
    assert_walk_stays_home(&tmp, &home, &cwd);
}

#[cfg(unix)]
#[test]
fn gone_folder_walk_stays_home_through_symlink() {
    let tmp = TempDir::new("gone-symlink");
    let home = tmp.home();
    fs::create_dir_all(home.join("a")).unwrap();
    std::os::unix::fs::symlink(tmp.0.join("outside/repo"), home.join("linked")).unwrap();
    let cwd = path_text(&home.join("linked/gone"));
    assert_walk_stays_home(&tmp, &home, &cwd);
}

#[test]
fn store_late_remote_resolves_earlier_rows() {
    let tmp = TempDir::new("late-remote");
    let home = tmp.home();
    git_origin(
        &home.join("flowgauge"),
        "https://github.com/acme/flowgauge.git",
    );
    // A repository with no origin whose name matches: from scratch it stays unattributed, so
    // a later run must not hand it to the heuristic either.
    write(
        &home.join("forks/flowgauge/.git/config"),
        "[core]\n\tbare = false\n",
    );
    let earlier = [
        turn_line(
            "req_gone_worktree",
            &path_text(&home.join("old/flowgauge/.claude/worktrees/job-gone")),
            "claude-opus-5",
            json!(1),
            "2026-05-01T09:00:00.000Z",
        ),
        turn_line(
            "req_no_origin",
            &path_text(&home.join("forks/flowgauge")),
            "claude-opus-5",
            json!(1),
            "2026-05-01T09:01:00.000Z",
        ),
    ];
    let later = turn_line(
        "req_remote",
        &path_text(&home.join("flowgauge")),
        "claude-opus-5",
        json!(1),
        "2026-05-01T09:02:00.000Z",
    );
    let root = home.join(".claude");
    let data = tmp.0.join("data");
    write(
        &root.join("projects/-p/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1.jsonl"),
        &(earlier.join("\n") + "\n"),
    );
    let first = regenerate_into(&root, &home, &data, None);
    assert_eq!(counts(&first), (2, 0, 0, 2), "no remote is known yet");
    write(
        &root.join("projects/-p/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2.jsonl"),
        &(later + "\n"),
    );
    regenerate_into(&root, &home, &data, None);

    let rebuilt = tmp.0.join("rebuilt");
    regenerate_into(&root, &home, &rebuilt, None);
    assert_eq!(store_text(&data), store_text(&rebuilt));
    let file = store_text(&data);
    let rule = |turn_id: &str| {
        let line = file
            .lines()
            .find(|line| line.contains(&format!("\"turnId\":\"{turn_id}\"")))
            .unwrap();
        let row: Value = serde_json::from_str(line).unwrap();
        (row["repository"].clone(), row["repositoryRule"].clone())
    };
    assert_eq!(
        rule("req_gone_worktree"),
        (json!("github.com/acme/flowgauge"), json!("heuristic"))
    );
    assert_eq!(rule("req_no_origin"), (json!(null), json!("unattributed")));
}

// Restores a folder's mode when dropped, so an assertion that fails cannot leave the temporary
// folder unremovable.
#[cfg(unix)]
struct RestoreMode(PathBuf);

#[cfg(unix)]
impl Drop for RestoreMode {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
    }
}

#[cfg(unix)]
#[test]
fn unreadable_checkout_is_not_its_enclosing_repository() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("unreadable-checkout");
    let home = tmp.home();
    git_origin(&home.join("outer"), "https://github.com/me/enclosing.git");
    let nested = home.join("outer/nested");
    git_origin(&nested, "https://github.com/me/nested.git");
    fs::create_dir_all(nested.join("src")).unwrap();
    let _restore = RestoreMode(nested.clone());
    fs::set_permissions(&nested, fs::Permissions::from_mode(0o000)).unwrap();
    let usage = read_session(
        &home,
        &[turn_line(
            "req_src",
            &path_text(&nested.join("src")),
            "claude-opus-5",
            json!(1),
            "2026-05-01T09:00:00.000Z",
        )],
        &[],
    );
    assert_ne!(
        resolution(row(&usage, "req_src")),
        (Some("github.com/me/enclosing"), RepositoryRule::Remote),
        "an unreadable checkout is not the repository enclosing it"
    );
}

#[test]
fn deleted_folder_with_an_unplain_spelling_reads_nothing() {
    let tmp = TempDir::new("gone-unplain");
    let home = tmp.home();
    git_origin(&home.join("hub"), "https://github.com/me/hub.git");
    fs::create_dir_all(home.join("hub/worktrees/project")).unwrap();
    let hub = path_text(&home.join("hub"));
    let unattributed = (None, RepositoryRule::Unattributed);
    let cases = [
        format!("{hub}/worktrees/project/./job-3"),
        format!("{hub}/worktrees//project/job-3"),
        format!("{hub}/worktrees/project/job-3/"),
        format!("{hub}/worktrees/project/x/../job-3"),
    ];
    let cases: Vec<(&str, _)> = cases
        .iter()
        .map(|cwd| (cwd.as_str(), unattributed))
        .collect();
    assert_resolutions(&home, &[], &cases);
}

#[test]
fn deleted_folder_spelt_through_a_live_checkout_is_not_that_checkout() {
    let tmp = TempDir::new("gone-dotdot-live");
    let home = tmp.home();
    fs::create_dir_all(home.join("app")).unwrap();
    let known_remotes = [(
        path_text(&home.join("app")),
        "github.com/me/app".to_string(),
    )];
    let cwd = format!("{}/app/../gone-x", path_text(&home));
    assert_resolutions(
        &home,
        &known_remotes,
        &[(cwd.as_str(), (None, RepositoryRule::Unattributed))],
    );
}

#[test]
fn home_spelt_with_a_trailing_slash_never_claims_a_deleted_folder() {
    let tmp = TempDir::new("gone-home-slash");
    let home = tmp.home();
    let known_remotes = [(
        format!("{}/", path_text(&home)),
        "github.com/me/dotfiles".to_string(),
    )];
    let cwd = path_text(&home.join("Projects/gone-app"));
    assert_resolutions(
        &home,
        &known_remotes,
        &[(cwd.as_str(), (None, RepositoryRule::Unattributed))],
    );
}
