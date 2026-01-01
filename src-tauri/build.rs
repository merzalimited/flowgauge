// Stages the desktop frontend BEFORE tauri_build embeds it: exactly index.html,
// the sample-CSV fixture the app fetches at runtime (the empty-state "load
// sample data" button) and LICENSE, which the Privacy & terms modal fetches into
// its own view. Staging lives HERE — not in a CLI before*Command — so
// every cargo entry point gets a correct frontend/ with cargo guaranteeing the
// CWD (the package dir): `tauri dev`/`tauri build`, bare `cargo build`/`check`,
// rust-analyzer on a fresh clone. The dir is pruned to the allow-list each run
// so a renamed/removed source file can never linger inside the shipped binary.
//
// RELEASE vs DEBUG embed (the code-protection seam):
//   - RELEASE (`tauri build`, PROFILE=release): embeds the MINIFIED, top-level-
//     mangled artifact dist/index.html produced by scripts/build-demo.mjs
//     (MANGLE_TOPLEVEL=1) — so the SHIPPED binary never carries readable source
//     (the gap that let an unzipped tester build expose the implementation). The
//     minified embed also strips the libs' inline /*! license */ banners, so the
//     MIT/Apache/OFL attribution travels out-of-band (THIRD-PARTY-LICENSES.txt)
//     and LICENSE rides along for the Privacy & terms modal's licence view; both
//     are emitted into dist/ by build-demo. The npm `tauri:build` script and the
//     CI tauri-release workflow run build-demo BEFORE cargo, producing dist/.
//   - DEBUG (`tauri dev`, `cargo check`, rust-analyzer): stages the raw
//     index.html for fast, debuggable iteration, plus the repo's LICENSE so the
//     licence view works in `tauri dev` too — never shipped.
// Fail closed: a RELEASE build PANICS if dist/index.html is missing or still
// contains a raw HTML comment, so a release bundle with un-minified source is
// UNBUILDABLE, not a silent regression. scripts/lib/desktop-embed-minify.test.mjs locks
// the same contract from the JS side.
//
// Deliberate staging choice documented in docs/desktop-shell.md:
// `tauri build` embeds the WHOLE frontendDist directory, which from the repo
// root would ship node_modules and — far worse — fixtures/_real/ (real company
// data, gitignored but on disk). Only the staged index adds the two local IPC
// origins; every other staged file is byte-identical to its chosen source.
mod desktop_csp;
mod jira_build_config;

use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

// (source path, staged relative path). The index.html and LICENSE sources differ
// by profile; the release-only third-party notices travel because minify strips
// the inline banners.
fn staged_files(release: bool) -> Vec<(PathBuf, PathBuf)> {
    let index_src = if release {
        "../dist/index.html"
    } else {
        "../index.html"
    };
    let mut list = vec![
        (PathBuf::from(index_src), PathBuf::from("index.html")),
        (
            PathBuf::from("../fixtures/jira_demo_showcase.csv"),
            PathBuf::from("fixtures/jira_demo_showcase.csv"),
        ),
    ];
    if release {
        list.push((
            PathBuf::from("../dist/THIRD-PARTY-LICENSES.txt"),
            PathBuf::from("THIRD-PARTY-LICENSES.txt"),
        ));
        list.push((PathBuf::from("../dist/LICENSE"), PathBuf::from("LICENSE")));
    } else {
        list.push((PathBuf::from("../LICENSE"), PathBuf::from("LICENSE")));
    }
    list
}

fn prune(dir: &Path, keep: &HashSet<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            prune(&path, keep);
            // remove_dir only succeeds on empty dirs — exactly what we want
            let _ = fs::remove_dir(&path);
        } else if !keep.contains(&path) {
            fs::remove_file(&path).expect("prune stale staged file");
        }
    }
}

// Fail closed on the SHIPPED frontend: a release embed must be the minified, TOP-LEVEL-
// mangled artifact — never readable source. Validated on the exact bytes about to be staged
// (no separate read), so what we check is what ships. Two heuristics, each keyed to a thing
// MANGLE_TOPLEVEL=1 build-demo guarantees and a missed step would leave behind:
//   - a surviving "<!--" ⇒ raw (un-minified) source (build-demo strips HTML comments);
//   - a surviving distinctive GLOBAL name ⇒ minified but NOT top-level-mangled (e.g. a plain
//     `node build-demo.mjs` with the flag forgotten) — closes the gap where "minified" alone
//     passed while the whole readable global API surface still shipped.
fn assert_release_index_protected(bytes: &[u8]) {
    let contains = |needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
    if contains(b"<!--") {
        panic!(
            "release build: ../dist/index.html contains an HTML comment (<!--), so it is NOT the \
             minified artifact — the desktop bundle must never embed readable source. Re-run \
             scripts/build-demo.mjs with MANGLE_TOPLEVEL=1.",
        );
    }
    // Stable top-level seam names; a properly top-level-mangled artifact contains NONE of them.
    // Keyed to a POOL, not one symbol, so a single future rename can't silently void the guard
    // (the prior single-sentinel form passed on raw source the moment that one name was
    // refactored away). Mirrors the JS pool in scripts/lib/desktop-embed-minify.test.mjs. If ANY
    // survives, top-level mangle did not run.
    const TOPLEVEL_SENTINELS: [&[u8]; 7] = [
        b"renderKPIs",
        b"normalizeRows",
        b"getCycleTime",
        b"monteCarloHowMany",
        b"effectiveStatusCategory",
        b"getCompletionDate",
        b"getLeadTimeSeries",
    ];
    if let Some(survivor) = TOPLEVEL_SENTINELS.iter().find(|s| contains(s)) {
        let name = String::from_utf8_lossy(survivor);
        panic!(
            "release build: ../dist/index.html still contains the global name '{name}', so it was \
             minified but NOT top-level-mangled — the desktop embed must hide the global API \
             surface. Run scripts/build-demo.mjs WITH --toplevel (or MANGLE_TOPLEVEL=1; the npm \
             `tauri:build` script and CI pass it).",
        );
    }
}

fn main() {
    use jira_build_config::{resolve_jira_build_config, CLIENT_ID_SETTING, RELAY_SETTING};

    println!("cargo:rerun-if-env-changed={RELAY_SETTING}");
    println!("cargo:rerun-if-env-changed={CLIENT_ID_SETTING}");
    let jira =
        resolve_jira_build_config(env::var_os(RELAY_SETTING), env::var_os(CLIENT_ID_SETTING))
            .unwrap_or_else(|diagnostic| panic!("{diagnostic}"));
    println!(
        "cargo:rustc-env=FLOWGAUGE_JIRA_BUILT_RELAY_URL={}",
        jira.relay_url
    );
    println!(
        "cargo:rustc-env=FLOWGAUGE_JIRA_BUILT_CLIENT_ID={}",
        jira.client_id
    );
    println!(
        "cargo:rustc-env=FLOWGAUGE_JIRA_BUILT_CREDENTIAL_SCOPE={}",
        jira.credential_scope
    );

    let release = env::var("PROFILE").as_deref() == Ok("release");

    // NOTE — the code-protection guarantee is RELEASE-PROFILE only: `tauri build` (the
    // documented + CI distribution path) compiles release, so a shipped bundle always takes
    // the minified branch. `tauri build --debug` would bundle on the DEBUG profile and embed
    // raw source — it is a local debugging aid, NEVER a distribution path. Build/ship via
    // `npm run tauri:build` (release). See docs/desktop-shell.md.
    let files = staged_files(release);
    let root = Path::new("frontend");
    let keep: HashSet<PathBuf> = files.iter().map(|(_, rel)| root.join(rel)).collect();
    prune(root, &keep);
    let index_rel = Path::new("index.html");
    for (src, rel) in &files {
        println!("cargo:rerun-if-changed={}", src.display());
        let dst = root.join(rel);
        // Watch the staged OUTPUT too: rerun-if-changed on sources alone lets
        // cargo skip this script when they're untouched — so a deleted
        // frontend/ (rm -rf, fresh checkout of an old clone) would never be
        // restaged and generate_context! panics. A missing watched path counts
        // as changed, forcing the rerun; the content-compare below keeps the
        // staged mtime stable so this never self-triggers.
        println!("cargo:rerun-if-changed={}", dst.display());
        fs::create_dir_all(dst.parent().expect("staged path has a parent"))
            .expect("create staging dir");
        // Content-compare before copying: an unconditional copy would bump the
        // staged mtime every run and make tauri-build's file watching see a
        // perpetually-dirty frontend.
        let source = fs::read(src).unwrap_or_else(|e| {
            // The release frontend + its license files come from dist/, produced by build-demo.
            let hint = if release {
                " — build via `npm run tauri:build` (runs scripts/build-demo.mjs with \
                 MANGLE_TOPLEVEL=1 to produce dist/), not `cargo build --release` directly"
            } else {
                ""
            };
            panic!("staging source {} unreadable: {e}{hint}", src.display())
        });
        // Validate the SHIPPED index.html on exactly the bytes being staged.
        if release && rel.as_path() == index_rel {
            assert_release_index_protected(&source);
        }
        let source = if rel.as_path() == index_rel {
            desktop_csp::desktop_index_bytes(&source).expect("stage desktop index policy")
        } else {
            source
        };
        if fs::read(&dst).map(|d| d != source).unwrap_or(true) {
            fs::write(&dst, &source).expect("stage frontend file");
        }
    }
    tauri_build::build()
}
