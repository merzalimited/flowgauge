use super::*;
#[cfg(unix)]
use crate::test_support::TempDir;
#[cfg(unix)]
use crate::usage::test_support::write_rollout;

// A folder link under `sessions` is followed to a rollout it reaches, the same real folder
// reached through two different links is walked once, and a link back up the tree still lets
// the walk finish instead of looping.
#[cfg(unix)]
#[test]
fn codex_walk_follows_links_once_and_ends() {
    let tmp = TempDir::new("codex-walk-links");
    let root = tmp.0.join("root");
    let a = write_rollout(&root.join("sessions/2026/09/11"), "a", &[]);
    let b = write_rollout(&root.join("outside"), "b", &[]);
    std::os::unix::fs::symlink(root.join("outside"), root.join("sessions/linked")).unwrap();
    std::os::unix::fs::symlink(root.join("outside"), root.join("sessions/again")).unwrap();
    std::os::unix::fs::symlink(root.join("sessions"), root.join("sessions/2026/loop")).unwrap();

    let paths = codex_rollout_paths(&root).expect("the walk to finish");

    assert!(paths.contains(&a));
    // b sits outside `sessions` and is reached only through whichever of the two links to its
    // real folder the walk visits first; the file name, not the path through a specific link,
    // is what proves it was read exactly once.
    let b_name = b.file_name().unwrap();
    assert_eq!(
        paths
            .iter()
            .filter(|path| path.file_name() == Some(b_name))
            .count(),
        1
    );
}

#[test]
fn transcript_paths_skip_subagent_backup() {
    let (_tmp, home) = crate::usage::test_support::fixture_home();
    let projects = home.join(".claude/projects");
    let subagents = projects
        .join("-__HOME__-flowgauge")
        .join("11111111-1111-4111-8111-111111111111")
        .join("subagents");
    let transcript = subagents.join("agent-a1b2c3d4e5f60718.jsonl");
    let backup = subagents.join("agent-a1b2c3d4e5f60718.jsonl.pre-move-backup");

    assert!(backup.is_file(), "subagent backup fixture must exist");
    let paths = transcript_paths(&projects).expect("discover transcripts");
    assert!(
        paths.contains(&transcript),
        "genuine subagent transcript must be selected"
    );
    assert!(!paths.contains(&backup), "subagent backup must be excluded");
}

#[test]
fn store_detects_folder_from_env_home_and_override() {
    let home = Path::new("/Users/dev");
    let claude = |typed, config_dir| source_root(typed, config_dir, home, ".claude");
    let codex = |typed, codex_home| source_root(typed, codex_home, home, ".codex");
    assert_eq!(claude(None, None), home.join(".claude"));
    assert_eq!(codex(None, None), home.join(".codex"));
    assert_eq!(
        claude(None, Some("/srv/claude-config")),
        PathBuf::from("/srv/claude-config")
    );
    assert_eq!(
        codex(None, Some("/srv/codex-home")),
        PathBuf::from("/srv/codex-home")
    );
    assert_eq!(
        claude(Some("/Volumes/moved/.claude"), Some("/srv/claude-config")),
        PathBuf::from("/Volumes/moved/.claude")
    );
    assert_eq!(
        codex(Some("/Volumes/moved/.codex"), Some("/srv/codex-home")),
        PathBuf::from("/Volumes/moved/.codex")
    );
    // A cleared field or an empty variable is unset, not a folder named "".
    assert_eq!(
        claude(Some("  "), Some("/srv/claude-config")),
        PathBuf::from("/srv/claude-config")
    );
    assert_eq!(
        codex(Some("  "), Some("/srv/codex-home")),
        PathBuf::from("/srv/codex-home")
    );
    assert_eq!(claude(Some(""), Some("")), home.join(".claude"));
    assert_eq!(codex(Some(""), Some(" ")), home.join(".codex"));
    // A typed `~` is the home folder, as the field's placeholder shows.
    assert_eq!(
        claude(Some("~/.claude-work"), None),
        PathBuf::from("/Users/dev/.claude-work")
    );
    assert_eq!(
        codex(Some("~/.codex-work"), None),
        PathBuf::from("/Users/dev/.codex-work")
    );
    assert_eq!(claude(Some("~"), None), PathBuf::from("/Users/dev"));
    assert_eq!(
        claude(Some("~other/.claude"), None),
        PathBuf::from("~other/.claude")
    );
}
