---
description: Build and troubleshoot the Flowgauge desktop shell and understand its native interfaces.
---

# Desktop shell (Tauri v2) build and runtime

The Tauri shell loads the **same single `index.html`** unchanged inside the OS
webview (WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux). No bundler or source restructure is introduced:
`src-tauri/` is the desktop-shell companion to the standalone artifact, while
the deliverable web artifact remains `index.html` alone.

## Prerequisites

- **Rust** (not tracked by npm): `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y`,
  then `source $HOME/.cargo/env`. (Xcode Command Line Tools required on macOS — usually present.)
- **cargo-about** (developer-local only, never installed in CI): `cargo install cargo-about --features cli`
  — the `--features cli` is load-bearing; without it the binary is not installed. Needed only to
  regenerate `src-tauri/THIRD-PARTY-RUST-LICENSES.txt` (see below); the CI verify gate is pure Node
  and never touches this tool.
- Node (already required for the test suite). The Tauri CLI is invoked via
  `npx` (not added as a dependency — kept lazy); `package.json` carries thin
  `tauri:*` script aliases so you don't have to retype the `npx` incantation.
- **Linux system libraries** (WebKitGTK 4.1 on GTK3, through Tauri 2.12 and wry 0.57), from Tauri's
  prerequisites page: Debian or Ubuntu
  `sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libssl-dev librsvg2-dev`;
  Arch `sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl librsvg`.

### Linux build box

Linux releases build locally in two isolated Docker containers, each mounting only the checkout and a
named volume for the toolchain, never the home directory. The `.deb` builds on Ubuntu 22.04, the oldest
supported base, so it installs on glibc 2.35 and newer and uses the system's libraries. The AppImage
builds on Ubuntu 24.04: it bundles its libraries, and 24.04 gives libsoup3 security fixes in its free
archive while 22.04 gives them only through Ubuntu Pro, so the AppImage needs glibc 2.39 or newer. Each
box compiles into its own target directory, `src-tauri/target/<box>/`, since cargo does not notice a
change of system libraries. The commands below run from the repository root on the host:

```bash
# Start both boxes: each mounts only the checkout and the shared toolchain volume.
docker run -d --name fg-deb-build -v "$PWD":/work -v fg-linux-toolchain:/toolchain ubuntu:22.04 sleep infinity
docker run -d --name fg-appimage-build -v "$PWD":/work -v fg-linux-toolchain:/toolchain ubuntu:24.04 sleep infinity

# System packages, as root in each box.
for b in fg-deb-build fg-appimage-build; do
  docker exec -u 0 "$b" bash -c "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y \
    --no-install-recommends libwebkit2gtk-4.1-dev build-essential curl wget file libssl-dev librsvg2-dev \
    ca-certificates xz-utils jq git pkg-config && chown $(id -u):$(id -g) /toolchain"
done

# Run a command in box $1 as the host user: every tool and cache lives under /toolchain, and each box
# compiles into its own target directory, src-tauri/target/<box>/.
box() {
  docker exec -u "$(id -u):$(id -g)" -e HOME=/toolchain/home -e CARGO_HOME=/toolchain/cargo \
    -e RUSTUP_HOME=/toolchain/rustup -e npm_config_cache=/toolchain/npm -e XDG_CACHE_HOME=/toolchain/cache \
    -e CARGO_TARGET_DIR="/work/src-tauri/target/$1" \
    -e PATH=/toolchain/node/bin:/toolchain/cargo/bin:/usr/local/bin:/usr/bin:/bin \
    "$1" bash -c "cd /work && $2"
}

# Toolchain, once: rustup, Node 26.13.1, cargo-about and cargo-audit.
box fg-deb-build 'mkdir -p $HOME && curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal'
box fg-deb-build 'curl -fsSLo /tmp/node.tar.xz https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-x64.tar.xz \
  && mkdir -p /toolchain/node && tar -xJf /tmp/node.tar.xz -C /toolchain/node --strip-components=1'
box fg-deb-build 'cargo install cargo-about --features cli && cargo install cargo-audit --locked'

# Build: the .deb on 22.04, the AppImage on 24.04.
box fg-deb-build 'npm ci && npm run tauri:build -- --bundles deb && node scripts/release-smoke-absent.mjs src-tauri/target/fg-deb-build/release/flowgauge'
box fg-appimage-build 'npm ci && npm run tauri:build -- --bundles appimage && node scripts/release-smoke-absent.mjs src-tauri/target/fg-appimage-build/release/flowgauge'
```

`src-tauri/rust-toolchain.toml` pins the Rust version, and rustup run inside the crate honours it, so the
box needs no toolchain choice of its own.

## Commands (run from the repo root)

```bash
# Dev shell — opens the app window, serves the staged frontend
npm run tauri:dev          # == npx --yes @tauri-apps/cli@^2 dev

# Real-shell smoke test — DEBUG-only probe boots, probes the webview, prints one line, exits
npm run tauri:smoke        # == FLOWGAUGE_SMOKE=1 npx --yes @tauri-apps/cli@^2 dev
# Time one live load with no clicks (DEBUG-only, Linux; installed app closed; see "Timing a live load")
FLOWGAUGE_SMOKE_LIVE=jira:example.atlassian.net/ABC/42 npm run tauri:smoke

# Release bundle under src-tauri/target/release/bundle/ (macOS .app + .dmg, Windows NSIS .exe, Linux .deb + AppImage)
npm run tauri:build        # minifies, creates the empty staging directory, stages the release assets, then bundles
```

First run compiles the Rust dependency tree (several minutes); subsequent runs
are incremental. `bundle.targets` in `tauri.conf.json` is `["app","dmg","nsis","deb","appimage"]`;
Tauri silently skips targets that don't apply to the current OS, so a macOS run
emits `.app` + `.dmg`, a Windows run emits the NSIS `.exe`, and a Linux run emits
the `.deb` and the AppImage from the same config. The Linux build boxes pass `--bundles deb` or
`--bundles appimage` so each package comes from its own base.

## Early releases: unsigned builds

A build from source produces unsigned macOS, Windows and Linux bundles. Public installer
downloads are pending. Use the commands below from a source checkout. The release workflow builds
an unsigned Windows installer, and a version tag on the main branch can attach it to a draft release.
Tester builds require a passing evaluation for the commit being packaged.

- **macOS (on macOS):** `npm run tauri:build` →
  `src-tauri/target/release/bundle/dmg/Flowgauge_<ver>_aarch64.dmg` (arm64; the
  `.app` is ad-hoc/linker-signed = *unsigned* for distribution). For a universal
  (Intel + Apple-Silicon) build, `cd src-tauri && rustup target add x86_64-apple-darwin` (inside the
  crate, so the target lands on the pinned toolchain the build uses) then, from the repo root,
  `npm run tauri:build -- --target universal-apple-darwin`. Before handing it out, run `node
  scripts/release-smoke-absent.mjs src-tauri/target/release/bundle/macos/Flowgauge.app/Contents/MacOS/*` (for the
  universal build, the same path under `target/universal-apple-darwin/`); exit 1 means a debug switch shipped.
- **Windows (local build):** `npm run tauri:build` produces the NSIS `.exe`.
  When the machine lacks WebView2, the installer downloads Microsoft's WebView2 bootstrapper at install time;
  that download is Microsoft's and this repository does not pin it.
  When it bundles, the Tauri tool downloads NSIS 3.11 from `github.com/tauri-apps/binary-releases` and the
  `nsis_tauri_utils.dll` plug-in from `github.com/tauri-apps/nsis-tauri-utils`, each checked against a hash written
  in the tool's own source, so the exact tool version in `package.json` fixes both. The Visual C++ runtime is built
  into `flowgauge.exe` and the installer carries no Visual C++ Redistributable.
  `tauri-build` (2.7.3 or later, the floor in `src-tauri/Cargo.toml`) links it statically by default under
  `build > windows > staticVCRuntime`, which `tauri.conf.json` leaves unset, so a machine without the Redistributable
  runs the app; the Universal C Runtime, part of Windows, stays dynamic. A local `npm run tauri:build` on Windows
  links the same way. Setting `staticVCRuntime` or the deprecated `STATIC_VCRUNTIME` to `false` makes the app need the
  runtime, and `vc_runtime_tests` in `src-tauri/src/vc_runtime_tests.rs` then fails on the Windows leg of the Rust
  tests. The release build's step "Check the C runtime is built in and no runtime file ships" fails the release
  unless `flowgauge.exe` imports no Visual C++ runtime DLL and the installer script packs no runtime file.
- **Linux (locally, in the [Linux build box](#linux-build-box)):** the recipe's two `box` build lines →
  `src-tauri/target/fg-deb-build/release/bundle/deb/Flowgauge_<ver>_amd64.deb` and
  `src-tauri/target/fg-appimage-build/release/bundle/appimage/Flowgauge_<ver>_amd64.AppImage`.

**Installing an unsigned build (unsigned is expected; tell users so):**
- Windows (SmartScreen bypass): run the `-setup.exe`. When Windows shows "Windows protected your PC", choose
  **More info**, then **Run anyway**. The installer fetches Microsoft's WebView2 itself if the machine lacks it, so
  the machine needs an internet connection for that one step. No Visual C++ Redistributable is needed.
- macOS (Gatekeeper bypass): download the `.dmg`, drag the app to `/Applications`, then
  `xattr -cr /Applications/Flowgauge.app` (or right-click the app → **Open**).
- Linux AppImage (any distribution with glibc 2.39 or newer, for example Omarchy and other Arch-based
  systems, Ubuntu 24.04 and newer, Fedora 40 and newer):
  `chmod +x Flowgauge_<ver>_amd64.AppImage`, then run it. It runs on Omarchy with only `fuse3`
  installed. If a system reports a FUSE error, run it with `--appimage-extract-and-run`, or install
  `libfuse2` ([AppImage FUSE troubleshooting](https://docs.appimage.org/user-guide/troubleshooting/fuse.html)).
- Linux `.deb` (Ubuntu 22.04 and newer, and Debian): `sudo apt install ./Flowgauge_<ver>_amd64.deb`.

Linux builds are unsigned too, but Linux has no Gatekeeper or SmartScreen equivalent to bypass: users
trust the download source. The AppImage is not yet cleared for public distribution, because it bundles
LGPL and GPL system libraries whose licence texts and source offers require release verification. The two Linux packages
trade differently:

- **Engine updates.** The `.deb` declares `Depends: libwebkit2gtk-4.1-0, libgtk-3-0` and uses the
  system's WebKitGTK, so it gets the distribution's security updates. The AppImage bundles GTK3,
  WebKitGTK, GLib and libsoup3 from the Ubuntu 24.04 box as they stand at build time, so it carries
  whatever fixes that archive had then, and updates only when a new AppImage is built. This is why the
  AppImage does not build on 22.04, where libsoup3 fixes need Ubuntu Pro.
- **Build-time downloads.** The AppImage build downloads four tools, none verified by the bundler:
  linuxdeploy (tag `linuxdeploy-07333c6`) and the AppRun wrapper (tag `apprun-old`) from
  `tauri-apps/binary-releases`; linuxdeploy-plugin-appimage from its `continuous` release; and, fetched
  by that plugin's appimagetool on every build, the AppImage runtime from the `continuous` release of
  `AppImage/type2-runtime`, which becomes the start of every AppImage and is the first code a user runs.
  Tags name releases whose files the publisher can replace, so they are not pins. Tauri caches the first
  three under `$XDG_CACHE_HOME/tauri`; the runtime is not cached. Each Linux release records the sha256
  of the three cached tools and of the runtime (the AppImage's leading bytes up to its squashfs image)
  as release provenance. These recorded hashes do not verify a future download.

**Linux graphics.** Only when a window opens blank or flickers, work through
[Tauri's order](https://v2.tauri.app/develop/debug/linux-graphics/): on NVIDIA, check the kernel has
`nvidia_drm.modeset=1`; then try `__NV_DISABLE_EXPLICIT_SYNC=1` (no cost); then
`WEBKIT_DISABLE_DMABUF_RENDERER=1` (slower rendering); `WEBKIT_DISABLE_COMPOSITING_MODE=1` is the last
resort.

## One desktop session

A normal second launch brings the existing `main` window forward and keeps its dashboard,
connection and pending work. It does not reload the page, reconnect Jira or create a second
working copy. On Linux and Windows, the single-instance plugin requests activation before
other plugins run. On macOS, opening the installed app from Finder or the Dock routes Tauri's
Reopen event to the same existing window; no macOS activation socket is used. A direct or
forced second binary launch on macOS can start another process, which the custody lock
refuses rather than forwarding it to the first one.

The native process acquires an operating-system file lock before configuring Jira credential
storage or creating the webview. It keeps that ownership while native credential work is
pending, including an operating-system secure-store prompt. The zero-byte lock and the
zero-byte restore blocks, when present, are local coordination files, not credential records:

| Platform | Instance lock | Jira restore block | GitHub restore block |
|---|---|---|---|
| Linux | `<OS-account-home>/.flowgauge-desktop.instance.lock` | `<OS-account-home>/.local/share/app.flowgauge.desktop/jira-restore-blocked` | `<OS-account-home>/.local/share/app.flowgauge.desktop/github-restore-blocked` |
| macOS | `<OS-account-home>/.flowgauge-desktop.instance.lock` | `<OS-account-home>/Library/Application Support/app.flowgauge.desktop/jira-restore-blocked` | `<OS-account-home>/Library/Application Support/app.flowgauge.desktop/github-restore-blocked` |
| Windows | `<OS-LocalAppData>/app.flowgauge.desktop.instance.lock` | `<OS-LocalAppData>/app.flowgauge.desktop-jira-restore-blocked` | `<OS-LocalAppData>/app.flowgauge.desktop-github-restore-blocked` |

The Jira paths shown are for the official build. Every other build appends a dot and its credential scope to
the Jira restore-block path: a digest of its relay and client ID pair, or `unconfigured` when it was built with
neither. These paths follow the operating-system user account; changing `HOME`, `XDG_DATA_HOME`,
`LOCALAPPDATA` or the working directory for one process does not make a separate saved-token
profile. None of these files contains an account or token. The lock file is left in place on exit;
its presence alone does not mean the app is running.

If a second process cannot obtain the lock, it shows a native explanation and exits without
opening a webview or touching the saved credential. If the account path or lock cannot be
opened safely, startup likewise refuses and asks the user to check profile permissions and
available disk space. Neither case takes ownership from the running process. Window focus
is subject to operating-system policy; an activation API error requests attention instead.
On Linux and Windows, the plugin can exit a second launch even when its notification did
not reach the first process, so a normal relaunch cannot promise visible activation or a
delivery error. The independent lock still prevents that process from using the saved Jira
credential if it reaches app setup.

With manual Jira Basic authentication, the token is entered in page JavaScript, passed
once through `invoke('jira_connect')`, then the form is cleared; it is never copied to app
state, `localStorage`, or logs. Rust retains it for the active run and saves it in the
operating system's secure credential store when available. A "Connect with Jira" OAuth
sign-in requests `offline_access`: its access token stays in Rust memory for the active
run, and its rotating refresh token is saved in the same store entry with the site and
`cloudid`, never in page JavaScript, a log or an ordinary file. The entry holds one
sign-in of either kind. A verified saved connection can be restored after a full
restart, including on an unsigned build. A webview reload recovers the Rust-process
session. AI provider keys remain session-only. The native restore
contacts Jira to verify the saved account when the app opens; for an OAuth sign-in it
first posts the saved refresh token to the OAuth relay and stores the rotated token
before Jira is contacted. The restore order, its failure cases and the stale-work fence
are in [the architecture manual](ARCHITECTURE.md#credentials-and-the-authentication-epoch);
the accepted residual risk is in [workers/README.md](../workers/README.md).

The GitHub sign-in is saved the same way, in its own store entry that holds only its refresh token, and is
restored at the first status read after a start with no device code. The rules, and the values the page is
told, are in [the architecture manual](ARCHITECTURE.md#github-connection). Before that restore, startup tries to import any GitHub caches left as JSON files into `desktop.sqlite3`; a later open, such as the saved pull request lookup, can complete it, as [the architecture manual](ARCHITECTURE.md#github-connection) describes.

After Jira startup settles, Flowgauge can reopen the last Project's saved copy when its GitHub account ID
matches the confirmed sign-in. A copy saved without an ID follows the live read path while signed in.
Last synced shows the time of the last completed read. Preview marks fresh card history while the rest of
the read is pending. A failed refresh keeps or restores the eligible saved copy and explains how to retry.
Switching datasets, deleting the saved copy or disconnecting retires that refresh. Deleting the copy during
a live-only startup read can leave fresh card history on screen and stops that read from saving the copy.

On Linux, restart restoration requires the desktop to provide a persistent Secret
Service collection. A provider may instead expose a temporary session collection; the
[Secret Service API](https://specifications.freedesktop.org/secret-service-spec/latest-single/)
has no persistence property, so Flowgauge cannot detect or promise restart persistence
for that configuration. The pinned backend passed native write, read-first, delete and
read-empty phases across a daemon restart using an isolated GNOME Keyring profile with
a persistent collection. That qualifies this provider profile, not Linux desktops
generally.

The durable zero-byte restore blocks in the app data folder, one for the current build's Jira sign-in and one for
the GitHub sign-in, contain no account or token. Each blocks startup restore of its saved sign-in while
a secure-store save, replacement or deletion is incomplete, and is removed only once that work is
verified. At each start the app checks both blocks before it restores either sign-in. A GitHub block
that stands also makes the app try again to delete the leftover saved sign-in at that start. A Jira
block does not retry its deletion at start; the retry control does that. A failed or oversized
replacement save leaves the new connection usable for this run. The app reports immediately that the
previous saved item may remain, then attempts verified deletion while keeping the restore block. A
confirmed deletion clears the block but retains the new connection's save-failure warning; an
unconfirmed deletion keeps the cleanup warning and retry control on the Jira connect panel. A small
card over a connected Jira board shows the same warning; a board whose sign-in Jira rejected, or a
GitHub, file or Snapshot dashboard, shows none.
Disconnect clears the live connection before any operating system prompt completes; the interface
reports pending cleanup. If deletion cannot be verified, the control is “Retry clearing saved sign-in”
when disconnected or “Disconnect and retry clearing saved sign-in” while a session is connected. A
replacement of either kind retires the previous saved sign-in. If the block cannot be established, a
new connection is refused. Disconnect still clears memory, advances the credential epoch and queues
verified deletion behind any older native store operation. While the block is unavailable, the app
warns that the saved sign-in may return after restart and keeps cleanup pending through a held, refused
or unlaunchable delete worker. A verified deletion and successful local block cleanup clear that
warning. If the block is absent and deletion remains unverified when the app exits, an old saved item
may return after restart. Keep the app open, correct local permissions or free space, then use “Retry
clearing saved sign-in”.

## The window bar

The main window opens centered on the primary monitor and shrinks to its usable area when needed.
On Windows, it measures and corrects the complete native frame before showing; other platforms use
native startup requests. Its default client size is 1440 × 920 logical pixels, with a 900 × 600
logical-pixel minimum. Full containment is unsupported where the usable area is smaller than the
minimum client size plus its native frame. Windows anchors an overflowing axis at the usable area's
origin and centers each axis that fits. The startup sizing and placement rules are in
`src-tauri/src/window.rs`, applied by the setup in `src-tauri/src/main.rs`.

The page header is the window bar. Windows and Linux have no system title bar; macOS keeps its
system buttons, laid over the header (`titleBarStyle: "Overlay"`, `hiddenTitle: true` and
`trafficLightPosition` in `tauri.conf.json`, which the other platforms ignore).
`trafficLightPosition` puts the buttons on the header's centre line. The desktop header carries no
"Local · no upload" badge, which the hosted web app keeps.

| Platform | System draws | Page draws |
|---|---|---|
| macOS | Traffic lights, over the header | Nothing; the header is inset on the left to clear them |
| Windows | Nothing | Minimise, maximise, close |
| Linux | Nothing | Minimise, maximise, close |
| Linux under Hyprland | Nothing | Close only, because Hyprland has no minimise and tiles instead of maximising |

**The kind.** `window_bar_kind` in `src-tauri/src/window.rs` chooses one of three values,
`traffic-lights`, `controls` or `close-only`, from the operating system and whether
`HYPRLAND_INSTANCE_SIGNATURE` is set, and hands it to the page as `window.__FLOWGAUGE_WINDOW_BAR__`
through an initialisation script. On Windows an initialisation script also runs in subframes; the
payload is a static, non-sensitive string. The page (`src/script/25-init.js`) draws the bar only in
the desktop shell and only for one of those three values: the web build, an unknown value and a
shell that sent none draw nothing.

**The operating system.** The same initialisation script sets `window.__FLOWGAUGE_OS__` to
`std::env::consts::OS`. The page (`src/script/25-init.js`) reads it only to set `data-chrome="opaque"` on
`html` in the Linux desktop app, where the header and view strip draw solid `--bg` with no backdrop blur.

**Permissions.** `src-tauri/capabilities/` holds exactly two files, both scoped to the `main`
window, and `scripts/lib/desktop-dialog-guard.test.mjs` pins them:

| File | Platforms | Permissions |
|---|---|---|
| `default.json` | All | `core:window:allow-start-dragging` |
| `window-controls.json` | Linux and Windows | `core:window:allow-minimize`, `core:window:allow-toggle-maximize`, `core:window:allow-close`, `core:window:allow-is-maximized`, `core:window:allow-internal-toggle-maximize`, `core:event:allow-listen` |

The page holds only the core commands it calls and no others: no `core:default`, so it cannot set a
title, read the app version or emit an event. macOS is granted drag only. The `title_bar_double_click`
command below is an app command. App commands need no capability entry: the app ships no permission
manifest, which is Tauri's default, so they are ungated and the capabilities gate core commands alone.
Channels need no permission. The Content Security Policy is unchanged: the buttons call the window
commands through the page's existing `invoke` path. The maximise button's tooltip reads "Maximise"
or, while the window is maximised, "Restore Down", following the window however it was maximised
or restored. The state is read with `is_maximized` and kept current by a `tauri://resize` listener, which are
the `allow-is-maximized` and `core:event:allow-listen` entries; both exist only on the bar macOS never
draws. The drag region's double-click toggle calls `internal_toggle_maximize`, the
`allow-internal-toggle-maximize` entry. `src-tauri/src/tests.rs` drives each core command the page
calls through Tauri's own permission check, and `scripts/lib/desktop-dialog-guard.test.mjs` pins the files.

`withGlobalTauri` stays `true`: the page needs `core.invoke`, `core.Channel` and `event.listen` from
`window.__TAURI__`. `window.__TAURI_INTERNALS__` is present whatever it is set to, so removing the
global would hide the wrappers without narrowing what the page can reach; the capability set is the gate.

**Dragging.** The header carries `data-tauri-drag-region="deep"`, so blank space anywhere in it
drags the window. On Windows and Linux a double-click there maximises or restores the window. On
macOS it does what the system setting "Double-click a window's title bar to" says, read at each
double-click so a change applies without a restart: Minimize minimises, No Action does nothing, and
Fill, Zoom, an unset value or one the app does not recognise maximise or restore. In full screen it
does nothing. Buttons and inputs inside it keep their own clicks. The file name is a focusable tooltip everywhere and the stats text is one in
the desktop window bar, so a press on them does not drag the window. The wordmark is the back-to-top
button, so a press on it does not drag the window, and it cannot be dragged out of the app as an
image. Tauri's drag script stops the `mousedown` event on a drag region, so the Filters drawer's
click-away listens in the capture phase, and a press on blank header space still closes the drawer. Tauri's drag script maximises whatever the
setting says and keeps its decision private, so `src/script/25-init.js` takes the macOS double-click
in the capture phase, stops its press selecting text, and calls `title_bar_double_click`, which rejects with `{kind:'window-call-failed'}` when a window
call fails and which the page does not read. The Mac
keeps counting clicks within its double-click speed, so each even click acts as a double-click and
no repeat press selects text. Its clickable list mirrors that script's, so a Tauri update re-checks
it on a real Mac.

**Known limits.**

- Windows 11's Snap Layouts hover menu on the maximise button is not available without the system
  title bar. This is accepted.
- On a screen too narrow for two windows at the 900-pixel minimum width (for example 1280 wide),
  snapping to an edge fills the full height but keeps the 900-pixel minimum width rather than half the
  screen.
- An unfocused macOS window cannot be dragged by the bar; click the window first.
- On macOS, Fill and Zoom both use the system zoom, because Apple publishes no call for Fill.
- On macOS, within the Mac's double-click speed, a third press on the header does not start a drag,
  because Tauri's drag script acts only on the first two presses; waiting for that time to pass
  restores it.
- Whether a sandboxed Mac App Store build can read the double-click setting is unproven; if it
  cannot, the double-click maximises.
- In full screen on macOS the traffic lights hide and the logo keeps its left gap.
- On Omarchy a double-click on the header does nothing, because Omarchy's default Hyprland window
  rule ignores every app's request to maximise (`suppress_event = "maximize"`). Maximise the window
  with Omarchy's own shortcut.
- When the header is tight it gives up the file name first, then the stats text, and never the
  eject button.

**Evidence.** Only a driven real shell proves window behaviour (drag, double-click, minimise,
maximise, close). The Windows behaviour above was observed in a Windows 11 virtual machine (Windows 11
build 26300, WebView2 155), not on a physical install. The macOS behaviour above was observed on a real Mac, on macOS 26.6.2, in a
debug build. Minimize, None and Fill were set in the app's own preferences rather than through the System
Settings pane, so the words that pane stores are not observed. The Chromium specs prove only what the page
draws and which commands it sends.

## macOS sandbox and credential storage

The current macOS build declares no App Sandbox entitlement. Its lock and restore-block paths
come from the operating-system account home under
[Apple's file-access contract](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox).
The official build uses the same Keychain service and account for manual and OAuth Jira sign-in. Every
other build uses an account with its credential scope added. A sandboxed distribution requires native verification
of sandboxed launch, credential restore after reinstall and update, failed deletion staying blocked
across restart, and coexistence of supported build variants. See
[Tauri's App Store packaging guide](https://v2.tauri.app/distribute/app-store/).

**App icon.** `src-tauri/icons/` (exactly the files listed in `tauri.conf.json`'s
`bundle.icon`) are the Flowgauge dial-o brand mark, generated from the tracked
brand source `docs/brand/desktop-icon-source-512.png`. To regenerate after a
brand refresh: `npx --yes @tauri-apps/cli@^2 icon "docs/brand/desktop-icon-source-512.png"`
then **delete the mobile/Windows-Store extras it also emits** (`android/`, `ios/`,
`Square*Logo.png`, `StoreLogo.png`, `64x64.png`, `icon.png`) — this is a
desktop-only product, so only the referenced icons are committed. The 512px
source is the brand kit's max; the largest Retina `.icns` slot (1024) is upscaled
(imperceptible on the geometric mark) — regenerate from a 1024/vector master if
one is ever added.

**Lockfile gotcha:** `time` is pinned at **0.3.47** in `Cargo.lock` — 0.3.48
fails to compile against `tauri-utils`/`cookie` (E0119 conflicting `From`
impls). A blanket `cargo update` will pull 0.3.48 back in and break the build;
if that happens: `cargo update time --precise 0.3.47` (re-check whether a
fixed release has shipped before bumping past it).

## Third-party Rust licence notices

`src-tauri/THIRD-PARTY-RUST-LICENSES.txt` is **generated — never hand-edit**. It
lists the licence text for every crate bundled into the three shipped targets'
builds (a subset of `Cargo.lock`; the exact crate count is stamped in the
generated file's own header, and dev-dependencies, non-target crates and
workspace-private crates are deliberately excluded), stamped
with a sha256 fingerprint of `src-tauri/Cargo.lock` so drift is detectable
without a full regenerate. The desktop app surfaces it via the Privacy & terms
modal's "open notices" button (desktop only — the web build has no Rust deps
to disclose). The `LICENSE` opens in the same modal's own view,
fetched from the staged frontend, on desktop and on the hosted web build. The
`open_third_party_notices` command rejects with `{kind}`: `not-found` when the bundled file
cannot be located and `open-failed` when the system viewer refuses it
(`src-tauri/src/notices.rs`).

The desktop bundle carries the first-party Apache `NOTICE` at `resource/_up_/NOTICE`.

**Refresh loop:** bump or add a Rust crate, or edit `src-tauri/about.toml` or
`src-tauri/about.hbs` → `npm run licenses:rust:refresh` → commit the regenerated
`THIRD-PARTY-RUST-LICENSES.txt` TOGETHER with that change, as one commit —
they're byte-significant together, exactly like the JS vendor set. Use cargo-about
0.9.2 or later: earlier versions discard some licence files they find, and the
gate does not notice.

**The gate:** `npm run licenses:rust` (bare `node scripts/rust-licenses.mjs`)
re-fingerprints `Cargo.lock`, `about.toml` and `about.hbs` and diffs them against the stamped header — pure
Node, no network, no Rust tooling, ~1s. Flowgauge's own release automation
runs it after `npm ci` and before the Rust build, so a stale or missing
notices file fails the release loud and fast, before any metered Windows
compile time is spent. `npm run tauri:build` does not run it, so a source build runs it by hand. The gate also fails when `tauri.conf.json` bundles a Linux package (`deb`,
`appimage`, `rpm` or `"all"`) but the targets in `src-tauri/about.toml` name no Linux triple, because the
notices would then omit the Linux-only crates.

## Linux webview stack: accepted advisories

`src-tauri/.cargo/audit.toml` ignores exactly the advisories in the table below; each is accepted for
the Linux build on the grounds given:

| Advisory | Crate | Why it is accepted |
|---|---|---|
| RUSTSEC-2024-0429 | glib 0.18.5 | Unsound `Iterator` and `DoubleEndedIterator` impls on `glib::VariantStrIter`. Its only constructor, `array_iter_str`, is used only inside glib itself: no other registry crate compiled for `x86_64-unknown-linux-gnu` names `array_iter_str` or `VariantStrIter`, and first-party code never uses glib. Clears once Tauri's Linux stack leaves `gtk` 0.18, through `gtk` 0.19 (glib 0.22) or GTK4 (tauri-apps/wry#1767); Tauri 2.12.6 and wry 0.57.2 still require `gtk` 0.18. |
| RUSTSEC-2024-0370 | proc-macro-error 1.0.4 | Unmaintained, compile-time only: a procedural-macro helper, so nothing of it runs in the app. |
| [RUSTSEC-2026-0370](https://rustsec.org/advisories/RUSTSEC-2026-0370) | zvariant 5.13.0 | Unmaintained with no patched release. Tauri's opener and single-instance plugins require it through zbus 5.17.0 for the Linux D-Bus stack. Its replacement is the wire module in zbus 6, so clearing this warning requires those upstream dependencies to migrate. |
| [RUSTSEC-2026-0371](https://rustsec.org/advisories/RUSTSEC-2026-0371) | zbus_names 4.3.3 | Unmaintained with no patched release. Tauri's opener and single-instance plugins require it through zbus 5.17.0 for Linux D-Bus names. Its replacement is the names module in zbus 6, so clearing this warning requires those upstream dependencies to migrate. |
| [RUSTSEC-2026-0372](https://rustsec.org/advisories/RUSTSEC-2026-0372) | zvariant_derive 5.13.0 | Unmaintained, compile-time only. Its procedural macros support zvariant in the Linux zbus 5.17.0 stack used by Tauri's opener and single-instance plugins. No patched release exists. The replacement macros ship in zbus 6, so clearing this warning requires those upstream dependencies to migrate. |

RustSec has withdrawn its ten gtk-rs GTK3 binding advisories (atk RUSTSEC-2024-0413, atk-sys RUSTSEC-2024-0416, gdk RUSTSEC-2024-0412, gdk-sys RUSTSEC-2024-0418, gdkwayland-sys RUSTSEC-2024-0411, gdkx11 RUSTSEC-2024-0417, gdkx11-sys RUSTSEC-2024-0414, gtk RUSTSEC-2024-0415, gtk-sys RUSTSEC-2024-0420, gtk3-macros RUSTSEC-2024-0419) because gtk-rs resumed GTK3 maintenance, so they need no acceptance. If a re-check reports one again, it is decided like a new advisory.

The glib reachability search lists, with `cargo metadata` filtered to the Linux target, every registry
crate compiled for `x86_64-unknown-linux-gnu` other than glib, and greps their sources for
`array_iter_str` and `VariantStrIter`; it passes when nothing matches.

**Re-check rule:** run `cargo audit` in `src-tauri/` before a Linux release. It fails on any
vulnerability advisory that `audit.toml` does not ignore, and when it cannot read its advisory database or
configuration, so a non-zero exit is investigated and decided before the release ships. Informational
advisories (unmaintained, unsound) and yanked crates print as warnings and do not fail it, so the release
also reads each warning: one on a crate the Linux build compiles is fixed or accepted in this table before the
release ships. Accepting an advisory adds it to both this table and `audit.toml`.

## How the frontend gets in — and a deliberate spec deviation

`build.frontendDist` points at `src-tauri/frontend/` (gitignored), staged by
**`src-tauri/build.rs`**: deterministic staging of the selected `index.html`,
`fixtures/jira_demo_showcase.csv` and `LICENSE` in both profiles. Only the staged
index differs from its selected input: it adds `ipc: http://ipc.localhost` to the
source meta policy's `connect-src`; all other staged files are byte-identical
copies. The standalone web artifact is unchanged (the
empty-state "load sample data" button fetches the fixture relative to the page,
and that relative fetch **works under the `tauri:` protocol** — verified by the
smoke test, resolving the open question noted in `wireSampleData`; the Privacy &
terms modal fetches `LICENSE` the same way into its own licence view). Release
also stages `THIRD-PARTY-LICENSES.txt` (below).

For `tauri build`, the configured `beforeBuildCommand` creates the empty
`src-tauri/frontend/` directory after minification and before Tauri checks that
`frontendDist` exists. It stages no assets. **`src-tauri/build.rs`** remains
authoritative for staging on every Cargo entry point: `tauri dev`/`tauri build`,
bare `cargo build`/`cargo check`, and rust-analyzer. It selects and stages the
allowed files, applies release guards and the desktop policy transformation,
copies licence files, and **prunes `frontend/` to the staged allow-list**, so a
renamed or removed source file cannot linger inside the shipped binary. Copies
are content-compared so unchanged runs don't churn mtimes. No manual Cargo
priming is needed.

The staged `frontendDist` design is deliberate:
`tauri build` embeds the whole `frontendDist` directory into the binary, which
from the repo root would ship `node_modules` and — far worse — `fixtures/_real/`
(real company data, gitignored but on disk). The desktop index's local IPC
insertion is confined to this staging directory; the standalone deliverable
remains the same single `index.html` reproduced from `src/`.
**After editing `index.html`, re-run `tauri dev`** so the stage refreshes (for UI
iteration keep using the no-cache HTTP preview — this shell is packaging, not a
dev loop).

### The embed is minified in release, raw in debug

`build.rs` selects a **different** index input per cargo profile, then applies
the same desktop-only IPC insertion:

- **Release (`tauri build`, `PROFILE=release`)** embeds the **minified** input
  `dist/index.html` produced by `scripts/build-demo.mjs`, the same page the web
  build produces, to keep the download small. `npm run tauri:build` and the CI
  tauri-release workflow run build-demo first; `build.rs` then **fails closed**:
  it refuses to build if `dist/index.html` is missing or still contains an HTML
  comment (`<!--` means raw source, not the build output). The minified embed
  strips the libs' inline license banners, so `THIRD-PARTY-LICENSES.txt` is
  staged alongside (attribution travels with the bundle), and `LICENSE` comes
  from `dist/`.
- **Debug (`tauri dev`, `cargo check`, rust-analyzer)** uses the **raw**
  `index.html` input for fast, debuggable iteration, and stages the repo's `LICENSE`
  so the licence view works in `tauri dev` and `tauri:smoke`. Never shipped.

⚠️ **`tauri build --debug` is the one footgun:** it produces a *bundle* on the
debug profile, so it embeds the **raw page** and skips the release guard. It is a
local debugging aid and **never a distribution path**. Always build and ship via
`npm run tauri:build` (release). (See `scripts/lib/desktop-embed-minify.test.mjs` and
`tests/desktop-embed-minify.spec.ts` for the anti-regression locks.)

## CSP inside the webview (the silent-break traps)

The staged source meta policy and Tauri's configured `app.security.csp` from
`tauri.conf.json` are both enforced: a request must satisfy each policy. Adding
an origin to the configured policy alone cannot override the source meta.

- `script-src 'self'` in the configured policy permits the four vendored,
  inlined libraries (Chart.js, PapaParse, chartjs-adapter-date-fns, Dexie) and
  the app script through Tauri's local inline-script hashes. These hashes belong
  to Tauri's configured policy; the source meta separately permits inline
  scripts. Supply-chain integrity is checked at build time:
  `vendor/vendor.lock.json` pins each asset's sha384, verified by
  `scripts/vendor-sync.mjs`, the vendor-integrity Node test and the offline-self-contained
  spec. No `'unsafe-hashes'` or inline-handler hash entry is needed:
  `index.html` has zero inline `on*=` event-handler attributes. A hash or nonce
  in the configured script policy causes CSP Level 3 to ignore `'unsafe-inline'`,
  so keep handlers wired through `addEventListener`.
- `connect-src 'self' ipc: http://ipc.localhost` in the configured policy permits
  the browser's local `invoke()` transport. Desktop staging inserts the same
  two IPC sources into the selected index's source meta, allowing that transport
  through both policies. The regression reads actual staged output and requires
  that removing the single inserted pair recovers the entire selected input
  byte-for-byte. Jira, relay, GitHub and AI-provider requests happen in native
  Rust transports, so their remote destinations are not added to the webview
  policy. See the [integration architecture](ARCHITECTURE.md#live-connect-and-desktop) for the native transports.
- `style-src 'self' 'unsafe-inline'` / `font-src 'self' data:` — the three
  webfonts (Fraunces / Inter Tight / JetBrains Mono) are inlined as base64
  `woff2`, so no Google Fonts origins (`fonts.googleapis.com` /
  `fonts.gstatic.com`) are allowed, matching the `<head>`.

## Jira OAuth sign-in (`src-tauri/src/jira/oauth.rs`)

Token renewal lives in `src-tauri/src/jira/renewal.rs`; each has its tests beside it in `src-tauri/src/jira/oauth/tests.rs` and `src-tauri/src/jira/renewal/tests.rs`.

A pending "Connect with Jira" sign-in waits up to 120 seconds (`OAUTH_CALLBACK_TIMEOUT`) for the
loopback callback on port 8117 before giving up with a callback-timeout error. While it waits, the
connect panel shows "Waiting for you to finish signing in in your browser…" with a Cancel button,
and both "Connect with Jira" and the manual Connect form are disabled.

The authorize request asks for `read:jira-work`, `read:jira-user` and `offline_access` (`OAUTH_SCOPES`). The
refresh token that `offline_access` yields is saved as described under
[One desktop session](#one-desktop-session). The sign-in step and renewal at startup and while the app stays open
pass through the relay the build was given, Flowgauge's in the official build. A build given none refuses
"Connect with Jira" before it binds the port or opens a browser. To build with your own relay, follow the
[relay guide](../workers/README.md#self-hosting-the-jira-relay-for-a-desktop-build). Native renewal starts shortly before Atlassian's reported expiry, or after a
refused Jira call, and retains the latest rotating refresh token in native memory. The relay never receives board
data; credential ordering, cancellation and failure handling are in
[the architecture manual](ARCHITECTURE.md#credentials-and-the-authentication-epoch).

Cancel is a dedicated cooperative bit, `JiraSession.oauth_cancel` (an `Arc<AtomicBool>`, separate
from the fetch-scoped `cancel` bit `jira_cancel` sets), reset when a `jira_oauth_begin` claims its
attempt, once it holds port 8117 and has opened the browser; a Cancel also ends the attempt, so one
pressed while the browser opens refuses the claim. The `jira_oauth_cancel` command sets it and logs
only the kind (`oauth cancelled`), never a code or token. `listen_for_callback` polls the bit on
every iteration (about every 200ms) and returns `cancelled` as soon as it's set, releasing port
8117; the sign-in checks its attempt again after the callback, before it spends the authorization
code, and after the token exchange and the site listing, so a Cancel pressed before the sign-in is
stamped wins and its token is dropped; an error the relay or the site listing returns first keeps
its own message. A Cancel pressed after the stamp, while the sign-in checks its one site or installs
its session, no longer stops it: the sign-in completes. On the page, Cancel shows "Sign-in
cancelled." and returns focus to Connect with Jira, with both paths usable again; a callback-timeout
keeps its own existing message.

The listener answers only Atlassian's redirect for the current attempt: a `GET /callback` whose `state`
matches the one this sign-in generated and that carries a `code` or an `error`. Every other connection
that sends a request (a local port scanner's `GET /`, a TLS hello, `/favicon.ico`, a `/callback` with a
missing or different `state`) receives a 404, and one that sends nothing is dropped after at most five
seconds without a reply; either way the wait continues until the genuine redirect, Cancel or the
deadline. No other local process can therefore end a sign-in early or supply its code; because the
listener serves one connection at a time, a process holding silent connections open can only delay the
sign-in, at worst to the 120-second deadline. Atlassian's error redirect for the current attempt ends it:
`error=access_denied` (Cancel on the consent screen, or an account with no Jira site to grant) surfaces
as `consent-denied` and its message; any other `error` value surfaces as `authorize-failed`;
`error_description` is never logged or shown.

## Claude Code telemetry listener (`src-tauri/src/telemetry.rs`)

A second loopback listener, after the Jira OAuth one above, receives Claude Code's own telemetry export so the
Usage tab can fill in an output count a transcript left unrecorded. It binds `127.0.0.1:14318` only while
the usage store is ready, Recording is On and no delete is in force (from launch when all hold, and again after
every successful regenerate), and closes on its next check, made every 2 seconds between connections, when the store is gone or
Recording is paused. The listener never deletes its spool, `usage-telemetry.jsonl` beside the store; only `usage_delete` does. Pausing Recording answers
only after the socket is closed. It serves one connection at a time within a 5-second deadline, accepting only a
`Content-Length`-framed, uncompressed `POST /v1/logs` addressed to `127.0.0.1:14318` or `localhost:14318` by
`Host`, checked against that fixed port rather than whatever port is actually bound; every other request gets a
plain status with no CORS header, so no page can reach it even after a preflight. Claude Code has sent
`Content-Length` framing, not chunked, from v2.1.212 on, which is this listener's minimum supported version. Of
a well-formed export's `claude_code.api_request` records, only `request_id` and `output_tokens` are kept, one
`{"requestId","outputTokens"}` line per record; every other attribute, including the identity ones Claude Code's
reports always carry alongside (`user.id`, `user.email`, `user.account_uuid`, `user.account_id`,
`organization.id`), is discarded before anything reaches disk. Whenever Flowgauge is not listening, whether it
is closed, its usage file is not started, a delete is in force, Recording is paused, or another program took port
14318 first, the listener holds no port at all, so whichever program is holding port 14318 at that moment receives Claude Code's whole log export
instead of Flowgauge: every event type, not only `claude_code.api_request`, carrying the identity attributes,
`session.id` and, from Claude's desktop app, `workspace.host_paths`. Full request-by-request framing, the spool's join, reseed, compaction and cap, and the
listener's states are under [The usage file](ARCHITECTURE.md#the-usage-file) in `docs/ARCHITECTURE.md`.

## AI transport commands (`src-tauri/src/ai.rs`)

The Coach chat sends its requests through a second native transport that
mirrors the Jira one: Rust attaches the key and forwards the request body page JS built, reading
exactly one thing in it, the tool allowlist (every `tools[]` entry must be a page-defined tool, so a
provider-run web search, web fetch, code execution or hosted MCP tool is refused before any request
leaves), and every prompt, schema and provider-shape decision stays in `src/script/07c-coach-ai.js`. The host is
chosen once, at connect: a fixed constant for a vendor (`https://api.anthropic.com`,
`https://api.openai.com/v1`) or a base URL the user typed for a compatible host (Ollama, LM Studio,
OpenRouter), validated in Rust (https anywhere; http only to a loopback host: `localhost`, 127.0.0.0/8
or `[::1]`; no user name, password, query or fragment) and stored beside the credential. The `local`
provider is a model server on this computer: it always takes a typed base URL, under the same rules but
to a loopback host only, for https as well as http. Its connect check reads at most 1 MiB of the model
list and answers `bad-json` past that. Only `ai_connect` and `ai_local_models` take an `endpoint`
argument, and `ai_local_models` takes nothing else; no other command takes a host, endpoint or URL
argument, and a test in `src-tauri/src/ai/tests.rs` scans the command signatures to keep it that way, so
no session request can move off the connected host. Redirects stay off for every
provider, so the key header is never replayed to another origin. The provider sets the request shape:
`anthropic` sends `x-api-key` and `anthropic-version`; `openai` and `local` send `Authorization: Bearer`; a typed
endpoint with no key sends no credential header (the Anthropic shape keeps its version header, which
names the wire shape, not the key). A loopback base gets a client that uses no proxy: reqwest honours
`HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY` from the environment when a client is built, and a plaintext
request to this machine must never be routed to a proxy host with the key and the body. The pipe's
contract is "no provider-run tool", not "no provider-side fetch": a URL-sourced image or document part in
`messages` or `input` would be fetched by the provider, and the pipe does not scan for one because page JS emits only
text, tool-result content and the provider's own prior turns echoed back to that same provider; nothing
else can author a content part. No crate: every provider rides the
existing hardened builder.

A command rejects with `{kind, ...context}` (`src-tauri/src/ai/failure.rs`); a bare name in the last column is a kind with no context, and a kind shown with braces carries the context it lists.

| Command | What it does | Error kinds |
|---|---|---|
| `ai_connect(provider, endpoint, model, key)` | Validates the provider, the optional base URL, the model name and the key in that order (each refused before any request), probes the host once with a token-free models listing (`GET /v1/models?limit=1` on the Anthropic shape, `GET /models` on the OpenAI shape), installs the credential in process memory, returns `{provider, endpoint, model, keyHint}` (the normalised base URL or `null` for a vendor's own host; the last four key characters only) | `unsupported-provider`, `endpoint-malformed`, `endpoint-insecure`, `endpoint-extra`, `endpoint-not-local` (`local` only), `invalid-model`, `invalid-key` (an empty key is allowed only with a typed endpoint), `client-init`, `auth-failed`, `bad-request`, `forbidden`, `not-found`, `rate-limited`, `overloaded`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `ai_local_models(endpoint)` | Lists what a model server on this computer offers, before any session: validates the base URL as `local` does (refused before any request), then sends one `GET /models` with no key and no body, reading at most 1 MiB. Returns `{models, omitted}`: up to 200 distinct model ids in the server's order; `omitted` is `true` when an entry had no id the app could send or fell past the 200 | `endpoint-malformed`, `endpoint-insecure`, `endpoint-extra`, `endpoint-not-local`, `client-init`, `auth-failed`, `bad-request`, `forbidden`, `not-found`, `rate-limited`, `overloaded`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `ai_complete(provider, body)` | Checks the tool allowlist, clears the cancel bit, then posts the body otherwise verbatim to the connected host (`POST /v1/messages` for Anthropic, `POST /responses` for official OpenAI, `POST /chat/completions` for a typed OpenAI-compatible endpoint, `local` included) under the connected key; returns the provider JSON | `unsupported-provider`, `bad-body` (not a JSON object), `server-tool-refused` (on the Anthropic shape a `tools[]` entry whose `type` is neither absent nor `custom`; on the OpenAI shape a `tools[]` entry whose `type` is not `function`, or a body carrying `web_search_options` or `plugins`; refused before any request), `not-connected`, `client-init`, `auth-failed`, `bad-request`, `forbidden`, `not-found`, `rate-limited`, `overloaded`, `network-error`, `bad-json`, `{kind:'http-status', status}`, `cancelled` |
| `ai_cancel()` | Sets the cooperative cancel bit; the completion in flight drops its request and returns `cancelled` (the body has already left, so the provider may still complete and bill it) | none |
| `ai_session_status()` | `{connected, provider, endpoint, model, keyHint}` so the page can restore its state after a webview reload; never the key | none |
| `ai_disconnect()` | Clears the credential and the cancel bit | none |

Log lines carry the operation and the kind's Display text (`ai connect: auth-failed`, or `ai connect: http-302` for an HTTP status), never the key, a header,
a payload or the typed endpoint. The AI key is process memory for the active run and is
re-entered each launch. Jira sign-in remembering does not change AI key custody.

## Usage file commands (`src-tauri/src/usage.rs` and `src-tauri/src/usage/`)

The [Usage view](ARCHITECTURE.md#the-usage-view) uses the same read-only GitHub sign-in for the toolbar and inline
refresh actions. Opening Usage starts this read only when a GitHub repository is selected and automatic refresh is on.
It lists granted installations/repositories and reads only the selected repository's metadata, retaining identity
and default branch, and complete all-state PR identities, titles, states, dates and head repository/branch names.
Local usage, conversation text, folder paths, branch lists and token counts are never uploaded. Leaving the
tab keeps a confirmed read in memory; [Privacy](PRIVACY.md#your-claude-code-codex-and-antigravity-usage-desktop-app)
says what hides or replaces a list. [Clearing your data](PRIVACY.md#clearing-your-data) says what removes the saved Usage pull request list. No Project or persistent cache is required; the local Usage figures remain available when GitHub matching is unavailable.

The Usage tab reads local Claude Code transcripts and Codex session logs for token usage, the recorded
session start type and Codex weekly allowance observations. Conversation text stays out of the file. The first read starts when the reader
opens Usage with a board loaded, never at launch, on a board load or on a restored tab; after a delete only Regenerate
reads again or migrates a restored `usage.jsonl`. Once the store exists, each app launch refreshes it while Recording is On and no delete is in force. The store is `usage.sqlite3` in the app
data folder (with its `-wal` and `-shm` files), which also records each log's size, modification time and Turn IDs
when last read, plus session IDs for Claude Code. An earlier version's `usage.jsonl` is migrated into it once and kept
as an untouched backup beside `usage-migrated.json`; `usage-index.json` is read once during the move and no longer used. The [usage file architecture](ARCHITECTURE.md#the-usage-file)
specifies reader upgrades, overlap, the record contract and repository resolution.

The commands below are in `src-tauri/src/usage/commands.rs`. The store they read and write is in
`src-tauri/src/usage/database.rs` and `src-tauri/src/usage/store.rs`, regeneration in `src-tauri/src/usage/regenerate.rs` and export in
`src-tauri/src/usage/export.rs`; the shared items and module lines are in `src-tauri/src/usage.rs`.

A command rejects with `{kind, ...context}` (`src-tauri/src/usage/failure.rs`); a bare name in the last column is a kind with no context, and a kind shown with braces carries the context it lists. `error` is the `io::ErrorKind` name (`Other` when Tauri could not resolve a folder, a task panicked, a delete could not write `usage-deleted`, or a `press` ending a delete found something other than an empty file at `usage-deleted` or `usage-delete-ended`, or found `usage-deleted` still there after its rename), `schema` is the file's or store's format number, `check` is the comparison a migration failed first (`bytes`, `tokens`, `cost`, `rows`, `allowance` or `turns`), and `claude`, `codex` and `antigravity` are the folders a regenerate looked in.

| Command | What it does | Error kinds |
|---|---|---|
| `usage_regenerate(claudeDir, codexDir, displayName, trigger)` | Single-flight: brings the store up to date with the transcripts under the resolved Claude Code folder (`claudeDir`, else `CLAUDE_CONFIG_DIR`, else `~/.claude`) and the rollouts under the resolved Codex folder (`codexDir`, else `CODEX_HOME`, else `~/.codex`), and the Antigravity transcripts under `~/.gemini/antigravity-cli` (fixed, no override). Reads of the Usage view answer beside its scan; only migrating a pending `usage.jsonl` excludes them. It follows the reader refresh and overlap rules above and returns `{folder, claudeFound, codexFolder, codexFound, antigravityFolder, antigravityFound, antigravityWorkspaces, rows, skipped, unkeyed, unattributed, lastRun, allowanceSkipped?}`. A Claude Code folder without `projects` reads nothing and answers `claudeFound: false`; a Codex folder holding neither `sessions` nor `archived_sessions` reads nothing and answers `codexFound: false`. The Antigravity folder is the third folder a regenerate looked in: `antigravityFound` is `false` when its `.gemini`, `antigravity-cli` or `brain` folder is missing or is a link, and `antigravityWorkspaces` is `read`, `missing` (no `conversation_summaries.db`) or `unreadable` (a link on its path, a file over 512 MiB, or a database without the expected table). `trigger` is `launch`, `open` or `press`; a missing or unknown value is refused before anything runs. The launch call sends `launch`, which with no store yet, and no history waiting to be migrated, reads nothing from any folder and answers `not-started`; the view sends `open` when the reader opens Usage onto no usage file, which with no store or pending history answers `not-started`, reading nothing, once `usage-deleted`, an empty `usage-delete-ended` or `usage-migrated.json` records a delete, and otherwise reads; the Regenerate button sends `press`, which reads even after a delete. While anything is at `usage-deleted`, `launch` and `open` read nothing and answer `delete-in-force` when a store survived the delete, else `not-started`; an accepted `press` renames it `usage-delete-ended` before the listener starts, moving and replacing only an empty file, and answers `io` with the listener closed and the delete still in force if it cannot. History is waiting to be migrated when `usage.jsonl` is present without `usage-migrated.json`; once `usage-deleted` or an empty `usage-delete-ended` exists, only `press` counts it. The telemetry listener is started only after an accepted run. It first opens the store, migrating a pending `usage.jsonl` into it; the answer may carry `migrationMarker: 'unwritten'` when the move succeeded but its marker could not be written. It reads nothing and answers `recording-paused` while Recording is Paused. Saving is one upsert-only transaction: nothing stored is deleted and the telemetry spool is left alone | `{kind:'usage-folders-missing', claude, codex, antigravity}` (only when no folder exists), `not-started`, `delete-in-force`, `recording-paused`, `usage-file-corrupt`, `{kind:'usage-file-schema', schema}`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}`, `{kind:'usage-migration-mismatch', check}`, `busy`, `{kind:'io', error}` |
| `usage_export()` | Opens a native save dialog (via `tauri-plugin-dialog`, from Rust so the webview needs no dialog permission) and writes the store in the `usage.jsonl` format to the chosen path, through a `.part` file renamed into place so a failed export leaves an existing target as it was; returns the path. Refuses a path among the app data folder's own files. Works while Recording is Paused. Shares the regenerate lock, so it answers `busy` while a regenerate runs | `no-usage-file`, `cancelled`, `export-target-reserved`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}`, `{kind:'usage-migration-mismatch', check}`, `busy`, `{kind:'io', error}` |
| `usage_export_turns(query, revision)` | Opens the same save dialog and writes the Turns the view's figures count for `query` as CSV: a header of the usage file's keys, then a row per Turn, with no cost column. A text cell whose first character a spreadsheet could read as a formula starts with `'`. `revision` is the one the figures were read at; when the store is no longer at it, nothing is written and the answer is `usage-changed`. That and an empty selection are refused before the dialog opens. Otherwise as `usage_export` | `usage-changed`, `nothing-selected`, and every kind `usage_export` answers |
| `usage_extent(open)` | Answers one JSON body from the last committed store, also while a regenerate scans: the store's extent (`revision`, display name, Turn and allowance counts, first and last instants, runtimes and repositories), migrating the store first if its history is pending and neither `usage-deleted` nor an empty `usage-delete-ended` exists. Tauri sends the body as the response to its `ipc` request and the page reads it with `response.json()`; only if that request fails does it fall back to its postMessage channel. On Linux the route is observed to be the `ipc:` custom scheme with no fallback; on macOS and Windows it follows from Tauri's source and has not been measured. Takes no path: the store's location is fixed. Works while Recording is Paused. It starts the slot the open's report reads, recording its read time, encode time and encoded size against `open`; it first clears an older open's measurement and leaves a newer open's in place, so only the newest open's measurement is held. `busy` means a delete or a migration is running, or a writer is running with no ready store yet. A refresh behind shown figures leaves `open` out and measures nothing. | `no-usage-file`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}`, `{kind:'usage-migration-mismatch', check}`, `busy`, `{kind:'io', error}` |
| `usage_summary(query, revision, open, selection)` | Reads as `usage_extent` does and returns one JSON body with the requested summary at the top level and `toolSummaries` holding `[runtime, summary]` pairs for the remaining views among All tools (`null`), Claude Code, Codex and Antigravity. `revision` is the extent's; a store at another revision answers `usage-changed`. For a matching `open`, it records the entire body's encoded size in the extent's slot and clears that size on failure or `busy`. `selection` numbers a read made for a changed selection; a higher number stops every unfinished read with a lower one, which answers `cancelled`. An open and a refresh send none | `no-usage-file`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}`, `{kind:'usage-migration-mismatch', check}`, `usage-changed`, `cancelled`, `busy`, `{kind:'io', error}` |
| `usage_page(query, list, offset, revision)` | Returns the next page of one long list of the summary of `query`, from `offset`, in the summary's order, with the same `revision` check. `list` names the list: branches, repository paths, unlinked work, a day's sessions or a session's Turns. It never migrates and writes nothing | `usage-changed`, `no-usage-file`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}`, `busy`, `{kind:'io', error}` |
| `usage_open_report(report)` | Takes the open's id (`open`) and writes one line to the native log for each open of the Usage view: the outcome (`complete`, `empty`, `failed` or `superseded`), the native read's time (the extent's store read) and its encode time (serialising the extent in Rust), the extent's and the summary's encoded sizes (`extent_bytes` and `wire_bytes`), `over_budget` (`true` only when their sum exceeds 1,000,000 bytes; an oversized answer is flagged and its figures stay exact), the transfer time (the page's round trip of the extent less the read and the encode, `unavailable` where either subtraction would go below zero; it holds the bridge crossing both ways and the page's JSON parse of the body), the parse (checking the extent and decoding the first summary), the add-up (the first summary's round trip), the paint and busy-wait figures, the busy poll count and the row count (the extent's Turns). Times are whole milliseconds. A figure the report leaves empty prints `unavailable`, as do the native read's figures (read, encode) and the transfer when the page has no record of a native read or its record was measured for another open than the report's `open`, and `extent_bytes`, `wire_bytes` and `over_budget` all together when either size is missing or was measured for another open than the report's `open`; never zero. Takes no host or path: the report is the only argument the page sends, its field list is closed, and an unlisted field is refused and logs nothing. Nothing leaves the device | none |
| `usage_recording()` | Returns `{recording}`, one of `on`, `paused` or `not-started`, from the store's setting, read-only under the regenerate lock and without migrating, so a pending migration answers `not-started` and a running regenerate or delete answers `busy` | `busy`, `{kind:'io', error}`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}` |
| `usage_set_recording(on)` | Single-flight: persists Recording as `on` or `paused` and answers the same shape. Paused answers only once the listener's socket is closed and its reason is `recording-paused`; On restarts the listener unless a delete is in force. With no ready store (or a pending migration) it writes nothing and answers `not-started` | `busy`, `usage-store-corrupt`, `{kind:'usage-store-schema', schema}`, `{kind:'io', error}` |
| `usage_delete()` | Single-flight: refuses, removing nothing, while `usage.jsonl` is present and `usage-migrated.json` is not a regular file; otherwise writes and syncs an empty `usage-deleted`, which a successful `press` renames `usage-delete-ended` and nothing removes, answering `io` with nothing removed and the listener untouched if it cannot; then stops the listener and removes `usage.sqlite3`, `usage.sqlite3-wal`, `usage.sqlite3-shm` and `usage-telemetry.jsonl` in that order with a plain single-file removal, skipping one missing or gone by its removal and stopping at the first it cannot remove or that is not a regular file; keeps every other file and leaves the listener closed. It also answers `busy`, removing nothing, while a read of the Usage view is running. A `-wal` or `-shm` left without the store makes the next open answer `usage-store-corrupt`. Returns `{removed, backup}`, `backup` being `{state:'kept', path}`, `{state:'missing'}` or `{state:'unconfirmed', path}` | `busy`, `usage-migration-pending`, `{kind:'usage-delete-failed', file, error, removed}`, `{kind:'io', error}` |
| `usage_telemetry_status()` | Returns the telemetry listener's live state, `{listening, port, received, rejected, dropped, lastReceived, recovered, unmatched, reason}`, from its atomics alone; never touches the regenerate lock, so it is never `busy` | none |

Log lines and the app's own state never carry a transcript's conversation text: `TranscriptLine`
(`src-tauri/src/usage/claude_code.rs`) names only the
keys a usage row needs, so `message.content`, tool input and `toolUseResult` are never deserialised.

## Omarchy theme command (`src-tauri/src/omarchy_theme.rs`)

On Linux, Flowgauge reads the current Omarchy theme so the desktop app can match it. The file is untrusted, because
what it holds reaches the app's styling. Nothing is written, no subprocess starts, and nothing leaves the device.

**Detection.** At startup, `.local/state/omarchy/current` under the home directory must be a directory. If it is, a
second initialisation script sets `window.__FLOWGAUGE_OMARCHY__` to the answer below, so the first paint has the
colours. If it is not, or the home directory cannot be found, there is no script. The path is the one Omarchy
hardcodes, not `XDG_STATE_HOME`; the older `.config/omarchy/current` is not read.

**The read.** `omarchy_theme_read()` takes no arguments and is registered only on Linux; as an app command it needs no
capability entry. It reads `theme/colors.toml` under that directory, in this order, and any failure makes the whole
answer `unavailable`:

1. It must be a regular file, because opening a named pipe would block.
2. At most 64 KiB, read through `take`.
3. Valid UTF-8.
4. Valid TOML, with `mode`, `theme_type`, `background`, `foreground` and `accent` each a string where present. Other
   keys are ignored.
5. `background`, `foreground` and `accent` are all present and each is `#` plus exactly six ASCII hex digits. Named
   colours, `#rgb`, `rgba(...)` and anything trailing are refused.
6. The mode follows Omarchy's own precedence: `mode`, then `theme_type`, then a `light.mode` file beside
   `colors.toml`, then light when the background's three channels sum above 382. A stated value other than `dark` or
   `light` is refused.

**The answer.** It is one of two closed shapes, with lowercase colours rebuilt from the parsed digits:

```json
{"status":"theme","mode":"dark","background":"#121212","foreground":"#bebebe","accent":"#e68e0d"}
{"status":"unavailable"}
```

It carries no reason or error text, so file contents cannot leave Rust other than as validated colours.
`omarchy_theme_refuses_every_value_that_is_not_a_colour` is the named test for that boundary.

**Known limits.** Strict TOML refuses files Omarchy's own lenient reader accepts, such as unquoted values, and the
legacy keys `bg`, `fg` and `color0` are not read; both answer `unavailable`.

## GitHub connection commands (`src-tauri/src/github/commands.rs`)

The third native transport signs the user into GitHub with a GitHub App's device flow, the `gh`
command-line tool's route: Rust asks `https://github.com/login/device/code` for a code, the page
shows it with a copy icon that confirms the copy or says it failed, the opener plugin sends the user
to `github.com/login/device`, and Rust polls `https://github.com/login/oauth/access_token` until
GitHub answers with a user access token. Only
the `client_id` travels, `CLIENT_ID` in `src-tauri/src/github/sign_in.rs` beside the rest of the sign-in;
the app has no client secret (the device flow needs none). The access token is
process memory in the managed `GithubSession` and lives 8 hours by GitHub's clock. The refresh token
GitHub issues beside it is saved in the secure credential store, and it renews the access token before
that lapses. A sign-in ends when GitHub refuses its refresh token, or when the app starts with no saved
copy. The
two hosts are constants and no command names a host, endpoint or path; the one URL a command does
take, the Project board address, is identification only, parsed into an owner and a Project number
that travel as query variables, and is never itself a request destination. A test scans the command
signatures for a host, endpoint, URL, base or path parameter and pins every host and route literal
in `github.rs`, `graphql.rs`, `installations.rs`, `rest_path.rs`, `sign_in.rs`, `requests.rs`, `commands.rs` and the read files `project.rs`,
`repository.rs`, `engineering.rs`, `usage.rs`, `timelines.rs` and `checks.rs`, the thirteen files that
hold every command, host and request the module sends, to those constants; the
destination guarantee rests on the literals, because a parsed reference passes the
signature scan under its own name. Redirects stay off. The Project read adds
`POST /graphql` on the same host, with the query and its variables in the body, and five REST reads
paged by number, never by the next-page URL GitHub supplies: `GET /user/installations`, and under
`/repos/{owner}/{repo}` a branch's `actions/runs`, a pull request's `pulls/{n}/commits`, a
commit's `commits/{sha}/check-runs?filter=all` and a commit's `commits/{sha}/statuses`, each built
from segments checked on the way in; no read touches a run's logs or artifacts, a check run's
annotations or the repository's contents. The Usage read also uses the fixed repository metadata endpoint
`GET /repos/{owner}/{repo}` described below. Each
`api.github.com` read carries `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`
and `User-Agent: Flowgauge/<version>`; the two `github.com` login posts carry `Accept: application/json`
and the same User-Agent, as the device-flow reference specifies. Every field GitHub returns is
bounds-checked before use: the codes are opaque ASCII, the code's `interval` is clamped to 1..=60 s and
its `expires_in` to 1..=3600 s, a token's `expires_in` is held for at most 8 hours, the verification
address must be on `https://github.com/` before the opener sees it, and a token answer without an
expiry is refused as an app-registration fault rather than kept indefinitely. On the page the sign-in
lives on the storefront card, and once a dataset hides the storefront a GitHub chip in the view-mode
strip carries the same Check sign-in and Disconnect, so a held token is never without a visible control.

Both merged reads use the [same CI window](ARCHITECTURE.md#the-desktop-github-project-read). Merges outside the inclusive 30 days ending at the merged read instant return `ci: {kind:"outsidewindow", readAt}`, even if a saved verdict exists. They enter neither the CI queue nor retries. Their review and revert evidence remains available.

A command rejects with `{kind, ...context}` (`src-tauri/src/github/failure.rs`); a bare name in the last column is a kind with no context, and a kind shown with braces carries the context it lists, each number `null` when GitHub named none.

| Command | What it does | Error kinds |
|---|---|---|
| `github_device_begin()` | Cancels any pending flow, asks for a device code, opens the verification page, parks the device code with its poll interval and deadline; returns `{userCode, verificationUri, expiresIn, interval, browserOpened}` (the device code never leaves Rust; a failed browser open is reported, not fatal). The flow is stamped with its epoch before the request goes out, so a disconnect, cancel or newer begin that lands while GitHub answers leaves nothing parked | `{kind:'device-flow-config', reason}` (the app is not registered for device flow or the client id is wrong), `superseded`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_device_wait()` | Polls at the interval GitHub set, adding 5 s on each `slow_down` or moving to the interval GitHub names, never shortening and never sleeping past the code's deadline, until the user approves; then reads `GET /user` for the login and account ID, installs the token unless a cancel, disconnect or newer flow landed meanwhile, and returns `{login, userId, saved}`, plus `savedDataKept: true` when the latest sign-in could not clear another account's saved GitHub data, the saved sign-in's state (listed in the [architecture manual](ARCHITECTURE.md#github-connection)) | `no-pending`, `cancelled`, `expired-code`, `access-denied`, `{kind:'device-flow-config', reason}`, `superseded` (a disconnect or newer flow won the race), `{kind:'rate-limited', reset, retry}` (the reset in Unix seconds or the wait in seconds, the other null), `auth-revoked`, `forbidden`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_cancel()` | Sets the cooperative cancel bit and advances the epoch; the wait in flight returns `cancelled`, whether it was sleeping or had a request in flight | none |
| `github_session_status()` | `{connected, login, userId, saved}`, plus `savedDataKept: true` when the latest sign-in could not clear another account's saved GitHub data, so the page can repaint after a webview reload; the first call of a run restores the saved sign-in before it answers; never the token | none |
| `github_check()` | Renews the token first when 30 minutes or less is left, then re-reads `GET /user` under it and returns `{login, userId, saved}`; a 401 drops the token from memory and keeps the saved record until the next start re-checks it. A token that lapsed while GitHub was answering is `auth-lapsed`, and the sign-in is kept for the next read to renew. A check that outlives a disconnect or a newer sign-in returns `not-connected` and touches nothing | `not-connected`, `auth-expired`, `auth-lapsed`, `auth-revoked`, `{kind:'rate-limited', reset, retry}`, `forbidden`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_project_fetch(projectRef, onProgress)` | Parses the pasted board address into the organisation and the Project number, then reads that Project's cards and Status history whole under the installed token: its identity first, so a Project the installation cannot see is one refusal carrying its remedy; then its fields with the Status column's options; then every item, archived ones included, each with its Status value, the instant it joined the Project, and the issue behind it when there is one, with that issue's Issue Type, labels and Status moves, read from the issue itself in batches of twenty and never from the Project's item list, whose nested timeline GitHub serves shortened, and its own-Project add and remove events (moves recorded against another Project are dropped and counted; add and remove events on another Project are dropped) and the earliest merge date and typed Review-line evidence among the first ten pull requests that closed it. Rust reads those pull requests' bodies transiently for the fixed line; bodies never cross to page JavaScript or enter a Snapshot. It reads no merged pull request and no CI result: it answers once the card history is read, so the dashboard does not wait for them, and leaves the closing pull requests it parsed in memory under the credential's epoch, with the read's point budget, for `github_project_merged_fetch`, and the repositories its issue and pull request items live in for `github_project_engineering_fetch`; a repository identity GitHub gave two names, or a name it gave two identities, refuses the read as `inconsistent-inventory`. Returns the Project's identity, Status field and options, every item and the three read-level totals of its history, with no revert or CI evidence. Each connection, nested ones included, is walked to the end of its own cursor, and the read stops as `inconsistent-inventory` when a total moves between pages, a node in any walked connection is handed back twice or without its identity, or the walk ends short of the count GitHub gave, rather than delivering half a Project. The read stamps the instant it began on the local clock; when a card's last move since it joined disagrees with its current Status (a current option other than the one it stands in, a clear while the card holds a Status, or a current option while it holds none) and was recorded at or after that instant, the card moved while the read ran and the load is refused as `inconsistent-inventory`, comparing the local clock against GitHub's timestamps so the refusal assumes a synced clock with no `Date` header parsed; recorded before that instant, GitHub's timeline omitted the move that reached the current Status and the card is flagged rather than refusing the load. A recorded clear or a last move to a retired name still reads regardless of when it was recorded. A Status move on a Project the sign-in cannot see and closing pull requests it cannot read are tolerated refusals, each counted; an add or remove event on such a Project is tolerated too and dropped uncounted, like any other Project's. The ordinary read estimate is five GitHub points per hundred items, one further point per batch of twenty items' timelines, one per batch of ten merged pull requests, plus five fixed points. Ambiguous historical Project refusals add one serial single-event request per raw-null Project event recorded at or after the loaded Project's creation, estimated at a minimum of one point each, and can cause a mid-read refusal with no dataset. The [Project read accounting](ARCHITECTURE.md#the-desktop-github-project-read) explains the allowance, local debit and terminal limits; a read whose items the initial budget cannot cover is refused before the walk with the reset instant. `onProgress` carries the phase (`project`, `fields`, `items`, `details`) with a loaded and total count, nothing from the Project itself. A cancel, a newer load, a disconnect or a token that lapses is checked between every pair of requests and once more before the result returns | `bad-project-ref`, `personal-project` (a user-owned Project no app can reach), `not-connected`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded`, `project-unreadable`, `query-error`, `bad-page`, `inconsistent-inventory`, `auth-revoked`, `forbidden`, `{kind:'project-read-budget', reset}`, `{kind:'rate-limited', reset, retry}`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_project_merged_fetch()` | Reads the merged pull requests the last Project fetch left, with no arguments: the page never names what to read. The closing pull requests and the read's point budget are held in memory under the credential's epoch and taken once; with none held, after Disconnect or a new sign-in, or once taken, it refuses `nothing-pending` before any request and stamps no generation. It first checks that the merged pull requests fit what the Project read left of the initial budget, and refuses `project-read-budget` with the reset if they do not, before any request. Then each merged closing pull request is read by id, ten to a request, for the merged pull requests among its first fifty cross-references that revert it (their titles and bodies read transiently and dropped, each revert's id, number, repository and merge date returned) and for its head commit, branch, head repository, opening time, draft events and whether it was force-pushed; then `GET /user/installations`, paged by number, for the accounts withholding the Checks, Actions or Commit statuses read (`ciPermissions`). Returns `{projectId, ciPermissions, updates}`: one `{id, reverts, revertsCapped, ci}` per distinct closing pull request, merged or not, where `ci` is `{kind:"outsidewindow", readAt}` outside the scan, `{kind:"notread"}` for each pull request owed a CI read, null for an eligible one whose Checks or Commit statuses permission is withheld and for an unmerged one, which has no reverts. Bodies and titles stay transient in Rust. It leaves the CI read owed to `github_project_ci_fetch`, held only when at least one pull request is routed. A stop, lost sign-in or failed read does not return the slot to memory; `github_disconnect` clears it and a newer fetch replaces it. The page starts it once the Project's card history is committed | `nothing-pending`, `not-connected`, `auth-expired`, `auth-lapsed`, `auth-revoked`, `cancelled`, `superseded`, `{kind:'project-read-budget', reset}`, `{kind:'rate-limited', reset, retry}`, `query-error`, `forbidden`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_project_engineering_fetch(onProgress)` | The pull request review and deployment reads of `github_engineering_flow_fetch`, made for the repositories the last Project fetch's issue and pull request items live in, the one holding the most items first. The page names nothing to read: those repositories are held in memory under the credential's epoch and taken once; with none held, after Disconnect or a new sign-in, or once taken, it refuses `nothing-pending` before any request and stamps no generation. Each repository is the one GitHub answered the Project read with, so none is looked up in an installation's inventory. Everything else is that command's: the fixed `GET /rate_limit` preflight with 50 requests or points in reserve, one ceiling of 300 requests for all the repositories together, the same per-repository reads, the same dropping of accounts and free text, and the same answer, `{repositoryId, readAt, reviews, changes}` per repository in the held order. The reads are whole-repository reads: they cover pull requests and deployments unrelated to the Project. Only a lost or lapsed sign-in, cancellation or supersession refuses the whole command; any other stop costs its own repository. A stop, lost sign-in or failed read does not return the slot to memory and leaves the CI read owed; `github_disconnect` clears it and a newer Project fetch replaces it. The page starts it once the merged read is applied, and before the CI read | `nothing-pending`, `not-connected`, `auth-revoked`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded` |
| `github_project_ci_fetch(onResults)` | Reads the owed CI verdicts `github_project_merged_fetch` left, in the order that read named the pull requests, under the Project read's budget, which continues. It reuses a final verdict saved in `desktop.sqlite3` under the same login, withheld grants and merge time, which spends no request, and saves each final verdict as soon as it is read, so a stopped read keeps what it saved. Besides the channel it takes the app handle, a Tauri injection the page does not send. The owed set is held in memory under the credential's epoch and taken once; with none held, or one held under another sign-in, it refuses before any request and stamps no generation. Each settled verdict goes out on `onResults` as `[{id, ci}]`, never `budgetexhausted`: a CI read GitHub refuses costs that pull request's verdict alone, while a CI request that meets a lost connection makes the command reject `network-error` once the walk ends, and a spent REST budget leaves the pull requests still owed `budgetexhausted`, which the answer carries as `{projectId, ciBudgetReset, updates}`, with the earliest reset in `ciBudgetReset` and `updates` complete in read order, one per routed pull request. Those pull requests stay in memory for `github_ci_retry`. A stop, lost sign-in or failed read does not return the set to memory; `github_disconnect` clears it and a newer fetch replaces it. The page starts it after the engineering read, for the pull requests the merged read left `notread` | `nothing-pending`, `not-connected`, `auth-expired`, `auth-lapsed`, `auth-revoked`, `cancelled`, `superseded`, `network-error` |
| `github_repositories(onProgress)` | Walks accessible installations and all their repository pages with the user token, preserving `(installationId,id)` identity. Private and archived choices remain eligible. Stable totals, unique identities and complete pages are required; installation and repository caps refuse the whole inventory | `repository-inventory-incomplete`, `not-connected`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded`, `bad-page`, `inconsistent-inventory`, `forbidden`, `{kind:'rate-limited', reset, retry}` |
| `github_repository_fetch(installationId, repositoryId, onProgress)` | Revalidates membership in the selected installation's complete inventory, then walks `Repository.issues` and every label page. Every outer repository and issue identity must match. Reads the account-specific CI permissions. Returns the repository descriptor, read instant and issue facts with the first ten closing pull request references, each carrying only its identity, merge date and typed Review-line evidence, the CI permissions and `mergedPullRequests:{kind:"notread"}`; the merged pull request count, revert evidence and CI verdicts come from `github_repository_merged_fetch`. It leaves the issues and permissions in memory for that command and sends no merged pull request, pull detail or CI request. Bodies stay transient in Rust. Refused/capped references are disclosed; malformed or conflicting evidence refuses the whole read. No Project history; the saved CI verdict file is used by `github_repository_ci_fetch` alone. Empty or refused reads preserve the shown dataset | `bad-repository-ref`, `repository-unreadable`, `project-unreadable`, `repository-issues-disabled`, `repository-inventory-incomplete`, `not-connected`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded`, `bad-page`, `inconsistent-inventory`, `forbidden`, `{kind:'rate-limited', reset, retry}` |
| `github_repositories_fetch(repositories, onProgress)` | Accepts 2–100 distinct installation/repository refs in inventory order under one generation and budget. Validates each installation inventory once and reads all selected issue/label inventories before the shared permissions, then answers; each member's merged pull request summary is `{kind:"notread"}` and no merged pull request, pull detail or CI request is sent. Fixed `GET /rate_limit` preflight and every subsequent HTTP attempt count toward 100 across this command, `github_repository_merged_fetch` and `github_repository_ci_fetch`; 50 REST requests or GraphQL points remain reserved. Core failures refuse the whole load. A budget stop in the permissions read retains complete issues with named per-member `qualityLimits`. Authentication loss, cancellation and supersession still refuse the whole load. Returns ordered `{reads, qualityLimits?}` or rejects with `{kind, ...context, repositoryIndex}`; null index means no selected repository was loaded, including a terminal failure after cores. Existing permissions and token custody apply | `repository-read-cap`, `repository-budget-unreadable`, `bad-repository-ref`, plus the single-reader failures above |
| `github_repository_estimate(repositories)` | The size check the page runs before every repository load, for the same 1–100 refs and with no channel. Revalidates each ref through its installation's complete inventory (read once per installation), then reads each repository's issue, closed issue and merged pull request counts in one GraphQL `nodes` query (`first:1`, so one to three query points whatever the selection holds: three connections for each of up to 100 repositories) and GitHub's free `GET /rate_limit`; about 1 to 2 seconds, 1 to 3 query points and one core request per hundred repositories. It reads no issue, pull request or CI record, takes no pull slot (`begin_estimate`, never `begin_pull`), so it does not advance the load generation, ignores `github_project_cancel` and leaves a read of an earlier load running, and sits outside the 100-request count and 50-request reserve. Like every read, it first renews a token near its end; only a changed or lapsed sign-in stops it, as `superseded` or `auth-lapsed`; the page cancels it by discarding the answer, with no command. Returns `{issues, mergedPullRequests, repositories, probeRequests, stageOneRequests, fits, big, firstSeconds, seconds, core, graphql}`: `firstSeconds` and `seconds` are `{low, high}` whole seconds to the first figures and to the finished load, from measured per-request times and the requests each stage sends under the load's own page, batch and cap constants; `core` and `graphql` are `{low, high, remaining, reset}`, the requests and query points the load could spend against what GitHub reports left and its reset in Unix seconds; `fits` is false when a combined load's stage one, its rate read, inventory pages and issue pages (`stageOneRequests`), needs more than the 100 requests it holds; `big` is true when `fits` is false, the load could take 10 minutes or more, or it could use half or more of either remaining allowance, and the page then asks before loading. A count that is missing, not a whole number or above 9007199254740991 refuses the check; no size stands in for it. A refusal carries `repositoryIndex` of the repository it concerns, or null | `bad-repository-ref`, `repository-unreadable`, `repository-issues-disabled`, `repository-inventory-incomplete`, `repository-budget-unreadable`, `not-connected`, `auth-expired`, `auth-lapsed`, `auth-revoked`, `superseded`, `bad-page`, `inconsistent-inventory`, `query-error`, `forbidden`, `{kind:'rate-limited', reset, retry}`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_engineering_flow_fetch(repositories, onProgress)` | The pull request review and deployment reads for Review Response Time, Change Lead Time and Deployment Frequency, started by the page as the second stage of its repository read, once `github_repository_merged_fetch` has answered and been applied for the same 1–100 refs, and only for a run still current. Revalidates each ref through its installation's complete inventory under the aggregate budget (fixed `GET /rate_limit` preflight, 50 requests or points in reserve) with its own ceiling of 300 requests for both reads, separate from the repository read's 100. Per repository it first walks `Repository.pullRequests` in OPEN, CLOSED and MERGED states, newest-created first, at most four pages of 50, with each pull request's dates, first 20 draft events and first 30 reviews. Reviewer and author account types and logins are compared in Rust to leave out bot, deleted-account and own reviews, then dropped, and the change requests that remain are counted in Rust, one round each, with no review commit requested; titles and bodies are never requested. Then, after one `GET /user/installations` names the accounts withholding Deployments: read, it reads per repository `GET /repos/{repo}/deployments` (three pages of 100), the first 20 statuses of the production deployments through one GraphQL `nodes` query per 50, `GET /repos/{repo}/pulls?state=closed` sorted by creation (three pages of 100), and the commits of the latest 100 traced merges (up to 250 each). Every account and all free text the deployment read’s answers carry, such as who created a deployment, pull request authors, titles and bodies, deployment payloads and commit messages, are dropped as they arrive; only numbers, identifiers, environment names, production flags and times survive. Returns `{repositoryId, readAt, reviews, changes}` per ref in order, with `reviews` either the read pull requests (`id`, `number`, `state`, dates, `readyAt`, `firstResponseAt`, `returnedToDraft`, `evidence`, and `reviewRounds`, a count of times sent back for changes or the reason it could not be counted) or `unavailable` with `access`, `read-failed`, `request-cap` or `budget` and its reset, and `changes` either the read evidence (`deployments`, `pulls`, `merges`) or `unavailable` with `permission` (naming the account), `access`, `read-failed`, `request-cap` or `budget`. Only a lost or lapsed sign-in, cancellation or supersession refuses the whole command; any other stop costs its own repository. Fixed hosts and paths; the deployment read needs Deployments: read, which the registered app asks for | `bad-repository-ref`, `not-connected`, `auth-revoked`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded` |
| `github_usage_pull_requests(installationId, repositoryId, onProgress)` | Revalidates the selected installation's complete repository inventory, reads fixed REST repository metadata, then reads the probe: one page of all OPEN, CLOSED and MERGED pull requests, most recently updated first, each with its `updatedAt`. The probe is the whole list when it has no next page and its count equals the total. Otherwise, when the saved list under this login is usable (same installation and exact name, a high-water mark, and a last full read under 24 hours old) and the probe's last pull request is strictly older than that high-water mark, the probe is merged into the saved list by node id, and the merge stands only if its count equals the total with distinct identities and numbers. Anything else walks every pull request in created-time ascending order. Each result is saved to `desktop.sqlite3` under the session lock while the read is current. Issues may be disabled. Returns `{repository, defaultBranch, readAt, pullRequests}`, the pull requests in number order, with validated identity, title, state, draft flag, lifecycle timestamps, head branch and nullable head repository. Every page must match the selected repository and complete stable totals without duplicate PR identities or numbers. No partial enrichment, Project requirement, CI read or Usage upload | `bad-repository-ref`, `repository-unreadable`, `project-unreadable`, `not-connected`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded`, `bad-page`, `inconsistent-inventory`, `auth-revoked`, `forbidden`, `{kind:'rate-limited', reset, retry}`, `network-error`, `bad-json`, `{kind:'http-status', status}` |
| `github_usage_saved_pull_requests(repository)` | Returns the Usage pull request list saved for `repository`, the `owner/name` the page holds, matched ignoring case, under the signed-in login, as `{login, read}`: `login` is the login the list was saved under, which the page names when it shows the list offline, and `read` is `{repository, defaultBranch, readAt, pullRequests}` in the shape `github_usage_pull_requests` returns. With no connected sign-in it returns the list under the saved list's own login, and refuses `not-connected` once the saved sign-in is `ended`, `forgotten`, `forget-pending` or `forget-failed`: the same split as the page's start modes, so a `remembered` sign-in whose session a revoked check dropped is answered too. Returns `null` when no list is saved for it, the saved list belongs to another login than the connected one, or the saved list is corrupt; a corrupt list is never returned. Opens only local storage, under the session lock Disconnect clears it under, so it sends no request: it reads `desktop.sqlite3`, first completing the one-time JSON import if startup could not. The page calls it before the repository listing on manual or automatic refresh. With an eligible offline start, opening Usage or refreshing reads only this local copy. Takes no path: the file is fixed | `not-connected`, `auth-expired`, `saved-data-busy`, `saved-data-unreadable` |
| `github_ci_retry(onProgress)` | Reads again only the merged pull requests the last read or retry left `budgetexhausted`, which this process holds in memory; the page names nothing to read. It re-reads the installations, then those pull requests' CI evidence through the same routes, saved verdicts, budget stop, guards and fences as `github_project_ci_fetch`, reporting the `checks` phase, and returns `{projectId, ciPermissions, ciBudgetReset, updates}`, one `{id, ci}` per owed pull request. A set owed under an earlier sign-in is refused before any request | `nothing-pending`, `not-connected`, `auth-expired`, `auth-lapsed`, `cancelled`, `superseded`, `auth-revoked` |
| `github_repository_merged_fetch()` | Reads the merged pull requests the last repository fetch left, with no arguments: the page never names what to read. The issues and permissions are held in memory under the credential's epoch and taken once; with none held, after Disconnect or a new sign-in, it refuses `nothing-pending` before any request and stamps no generation. It reads each member's metadata-only merged pull request inventory, newest-created first, capped at ten pages of 100, then the deduplicated pull details with their revert evidence, within the combined 100-request budget and 50-request reserve the fetch started, with any stop already latched. Pure access errors withhold a member's count; mixed or unknown errors reject the read. Returns `{repositories: [{repositoryId, mergedPullRequests, ciBudgetReset}], qualityLimits, updates}`: each member's checked/total/unlinked/capped summary or `unavailable` with `access`, `read-failed` or `budget`, the combined limits replacing the fetch's, and one `{id, reverts, revertsCapped, ci}` per closing pull request, where `ci` is `{kind:"outsidewindow", readAt}` outside the scan, `{kind:"notread"}` for each pull request owed a CI read and a null verdict for an eligible one whose Checks or Commit statuses permission is withheld. Bodies stay transient in Rust. It leaves the CI read owed to `github_repository_ci_fetch`. A stop, lost sign-in or failed read does not return the slot to memory; `github_disconnect` clears it and a newer fetch replaces it. The page starts it once the dashboard commits | `nothing-pending`, `not-connected`, `auth-expired`, `auth-lapsed`, `auth-revoked`, `cancelled`, `superseded` |
| `github_repository_ci_fetch(onResults)` | Reads the owed CI verdicts `github_repository_merged_fetch` left, newest merged pull request first (`merged_at` descending, then number, then repository), under the repository read's budget, which continues: the combined 100-request count and 50-request reserve cover the fetch, the merged read and this command. It reuses a final verdict saved in `desktop.sqlite3` under the same login, withheld grants and merge time, which spends no request (a no-checks verdict is reused only once a read at least 24 hours after the first agreed), and saves each final verdict as soon as it is read, so a stopped read keeps what it saved. Besides the channel it takes the app handle, a Tauri injection the page does not send. The owed set is held in memory under the credential's epoch and taken once; with none held, or one held under another sign-in, it refuses before any request and stamps no generation. Each settled verdict goes out on `onResults` as `[{id, ci}]`, never `budgetexhausted`, which the answer carries as `{repositories: [{repositoryId, ciBudgetReset}], qualityLimits, updates}`, with `updates` complete in that owed order, newest merged first. A stop, lost sign-in or failed read does not return the set to memory; `github_disconnect` clears it and a newer fetch replaces it. The page starts it after the engineering read, for the pull requests the merged read left `notread` | `nothing-pending`, `not-connected`, `auth-expired`, `auth-lapsed`, `auth-revoked`, `cancelled`, `superseded` |
| `github_load_report(report)` | Writes one line to the native log for each GitHub load the page finishes: the kind (`project`, `repository`, `usage-pull-requests`, or `usage-pull-requests-saved`, which the page sends only for a saved list it shows, always `committed`), the outcome (`committed`, `cancelled`, `superseded`, `not-committed` or `failed`) and the total time in whole milliseconds. Takes no host; the field list is closed, so an unlisted field is refused and logs nothing. The line carries no token, login or repository name. Nothing leaves the device | none |
| `github_project_cancel()` | Sets the load's own cancel bit and advances its generation; the load in flight returns `cancelled` at its next check, and an answer already on its way back cannot revive it | none |
| `github_disconnect()` | Clears the token and the pending flow, forgets the pull requests owed a CI retry and the repository reads still owed to the merged and CI commands, and tries to delete `github-ci-cache.json` and `github-usage-pull-request-list.json` and to clear both caches' rows in `desktop.sqlite3`, all under the session lock, sets the cancel bit, stops any load in flight and advances the epoch, so an in-flight wait cannot commit and a read settling now writes no verdicts. It also raises the restore block, deletes the saved refresh token and reads it back, then returns `{saved, unremoved}`: `saved` is `forgotten` once the delete is confirmed, `forget-pending` or `forget-failed` otherwise, and `unremoved` lists `database_busy` or `database_unreadable` for the rows, and `ci_cache` and `usage_list` for the legacy files, or is null when the store wait ran out before the worker said. The wait for the store is bounded at ten seconds | none |

Log lines carry the operation, the outcome kind and numbers (`github device wait: ok saved=remembered`, `github disconnect: saved=forgotten`),
never a code, the token, a header or the login. Disconnect is local: GitHub exposes no token-revoke
route the device flow can call without a client secret, so the user revokes at GitHub Settings →
Applications → Authorized GitHub Apps, and the card says so.

### Minimum permission set

The registered app asks for the smallest set that reads a Project and the issues, pull requests and
deployments it draws from, including each issue's Project Status history and its closing pull requests. The
owner-run live probe, described below the table, checks them against a real installation.
`Contents: No access` is the negative control: the probe reads the repository's `HEAD`
object in the first standalone GitHub GraphQL request and requires HTTP 200, an explicit `null`,
and exactly one `FORBIDDEN` error at `repository.object`. The independent positive query must have
zero GraphQL errors, readable sampled issue and pull-request content, and a dated Status change
identifying the selected Project. The probe applies GitHub's `since` filter to the Project-item
issue and pull-request timelines, starting at the selected Project's creation.

Every request uses the App's user access token (`ghu_`, 8 h).

| Permission | Level | Why | Probe field | Expected response |
|---|---|---|---|---|
| Repository: Metadata | Read-only | Mandatory for any app; names the repository | `repository.id`, `repository.isPrivate` | `repository` readable, with `id`, and `isPrivate` true |
| Repository: Issues | Read-only | Issue items, close dates, timeline status events | the last five closed issues' `closedAt` and dated `timelineItems` (closed, reopened, added-to-Project, Project Status changed) | HTTP 200, readable, every event dated |
| Repository: Pull requests | Read-only | Pull request items and their status events | a merged pull request's `mergedAt` and dated `timelineItems` (merged, closed, added-to-Project, Project Status changed) | HTTP 200, readable, every event dated |
| Repository: Contents | No access | Nothing in the product reads code | `repository.object(HEAD)` refused | `null` with the only error, `FORBIDDEN` at `repository.object` |
| Organization: Projects | Read-only | The Project, its fields and items, and each item's Project Status history | `organization.projectV2.fields`, twenty items' `fieldValues` and `content` (the issue or pull request) with the content's `timelineItems` naming the Project | the fields and items readable, no item's issue or pull request redacted, and at least one dated Status change naming the Project since its creation |
| Repository: Issues (sub-issue total) | Read-only, the same Issues permission | Marks an issue with sub-issues as a parent item, left out of delivery figures; the parent link is not read; on repositories the token cannot read, the house definition: the total counts the sub-issues GitHub returns for the token | `subIssuesSummary.total` on each of the Project's first twenty items whose content is an issue | an integer `total` on every issue item |
| Repository: Pull requests (body check) | Read-only, the same Pull requests permission | Review-round evidence from the fixed review line | a merged pull request's `body` | `body` readable as a string |
| Repository: Checks | Read-only | CI before green reads each eligible merged pull request's check runs, including earlier attempts | `commits/{sha}/check-runs?filter=all` on each eligible merged head | HTTP 200 with the head's check runs; on a re-run head `filter=all` also returns the earlier attempt's check runs, inside the runs' check suites |
| Repository: Actions | Read-only | CI before green reads each eligible merged pull request's workflow runs by branch, with run conclusions, attempts and creation times | `actions/runs?branch=<head branch>&created=*..<mergedAt>` for each eligible merged pull request | HTTP 200 with the branch's runs; a list can answer empty and fill on a later read, which the product cross-checks |
| Repository: Commit statuses | Read-only | CI before green reads commit statuses on the merged head, and on every commit once one reported there, counting a failed or errored status as red | `commits/{sha}/statuses` on each eligible merged head | HTTP 200 with the list of statuses, empty where CI reports through check runs only |
| Repository: Pull requests (head commit and draft events) | Read-only, the same Pull requests permission | The merged head commit and the times a pull request left or returned to draft | `headRefOid` and `timelineItems` of ready-for-review and convert-to-draft events, with `createdAt`, in one GraphQL batch over the last 10 merged pull requests | HTTP 200, no errors; `headRefOid` present and each event with its `createdAt` |
| Installations | No extra permission | Reports each installation's permissions, so the granted level is read rather than assumed | `GET /user/installations` | HTTP 200 with no further page; every installation returned grants Commit statuses: read and Deployments: read, and none carries a Contents permission |
| Repository: Deployments | Read-only | Change Lead Time reads the repository's deployments with their commit, environment and creation time, the statuses of its production deployments, the closed pull requests with their merge commits, and the commit times of a deployed pull request | `GET /repos/{repo}/deployments` newest first; `nodes(ids)` over the production deployments for `databaseId`, `commitOid`, `environment` and the first 20 statuses; `GET /repos/{repo}/pulls?state=closed` sorted by creation; one traced pull request's commits | deployments newest first; a deployment flagged production can sit in an environment not named production, so the flag and the name both mark production; statuses with no errors and no null node, each node's `databaseId`, commit and environment equal to the REST list's; closed pull requests newest created first, each merged one with a merge commit; a deployed merge commit traces to its pull request; each commit's committer date a valid instant |

The probe: `live_github_permission_probe`, an ignored test behind the `live-github-probe` Cargo feature in
`src-tauri/src/github/live_probe.rs` that runs the real device flow in the terminal (it prints the user code and opens nothing), checks both permission controls,
and prints `GITHUB-PROBE` lines to classify each field. It also prints the app's installations with
their checks, actions, pull request, commit statuses and deployments permissions, and fails unless every
installation it reads grants Commit statuses read and Deployments read and none carries a Contents permission. It reads
one page of up to 100 installations and does not check that read's status, so confirm `http=200` and `has_next=false`
in its output. It prints the errors
and cost of the batched query over the repository's last ten merged pull requests (head commit and
ready-for-review and convert-to-draft events), each pull request's workflow runs by branch with the
lag from a ready-for-review event to the first run, each merged head's check runs, the count of each
merged head's commit statuses (a count only: no context, description, link, poster or commit id), the
deployments list, how many are production and their statuses' states (counts only: no commit id, environment
name or creator), the closed pull requests, how many of them a production success traced by merge commit, and
whether one traced pull request's committer dates are instants, and force-push lines.

```sh
cd src-tauri && FLOWGAUGE_LIVE_GITHUB=1 GITHUB_PROBE_ORG=<org> GITHUB_PROBE_PROJECT_NUMBER=<n> \
  GITHUB_PROBE_REPO=<owner>/<repo> cargo test --locked --features live-github-probe live_github_permission_probe -- --ignored --nocapture
```

The Usage pull request read uses the App's existing Metadata and Pull requests read grants with the same
native user token. `RepoPath` validates the inventory-derived owner/repository before exactly one
`GET /repos/{owner}/{repo}`; a response URL never supplies a destination. HTTP 200, matching `node_id` and
`full_name`, and a present non-empty string `default_branch` are required. Only identity and the default branch
survive this REST response; additional repository properties are discarded in Rust. The subsequent fixed
GraphQL reads send only `repositoryId` and, for the walk, its pagination cursor: the probe, and the `UsagePullRequests`
walk when the probe does not settle the list. Both read every state,
with no body, comments, commits, reviewers or issue links. Local Usage rows, paths, branches, token counts and
model names never enter either request. Redirects, malformed identity/default branch, denied or incomplete
pages, invalid PR fields, cancellation and credential changes withhold the whole enrichment. Deleted head
repositories remain null, while the recorded head branch survives branch deletion. `readAt` records the load's
start instant; a complete walk is an API read, not a transactional snapshot of repository history. The shared
`github_project_cancel` command and generation guards fence this read as they do the existing repository read.

Repository issues is appended after the Project controls. Choose repository explicitly requests inventory;
sign-in does not. The native size-six Repositories listbox accepts one or more choices. Loading is disabled with
none selected, says Load repository for one and Load N repositories for several. Repository choices and selected
refs remain only in `state.githubRepositoryPicker` and are cleared on disconnect or when the sign-in ends. A selection through
two installations refuses by name and asks for one installation; issues-disabled repositories are named. Cancel, selection changes and
other dataset commits fence late replies; retries are explicit and keep the previous dataset. The repository
read uses `GET /user/installations/{installation_id}/repositories` and fixed-host GraphQL with identities, never
a provider-supplied URL. It requests no new grant and retires pending Project CI retries. One selection keeps
`github_repository_fetch`; several use `github_repositories_fetch` with immutable refs in inventory order. The
aggregate command validates each distinct installation once and completes all selected issue/label inventories
before additional pull request checks. It starts with fixed `GET /rate_limit` under one generation and budget, which
`github_repository_merged_fetch` and `github_repository_ci_fetch` continue. The dashboard commits after the issue read;
the page then runs the merged, engineering (`github_engineering_flow_fetch`) and CI reads one at a time.
The chooser rejects more than 100 selections before invoking native code; 100 selections need not fit the budget.
Re-listing clears selection and resets Load repository to disabled immediately, including failed/cancelled lists;
sign-out and a sign-in that ends reset the same control. The chooser and source advisory explain:

Choose up to 100 repositories. Combined reads stop after 100 GitHub requests and keep 50 requests or points in reserve. All selected issue inventories are read before additional pull request checks. Remaining requests are used for those checks; any limits are named for each affected repository. An incomplete issue inventory never replaces your current dataset.

A core failure names the failed repository and every later unattempted repository. A null-index terminal failure
says no selected repository was loaded without claiming those issues were unread. Optional budget stops retain
completed evidence and name unfinished permissions, merged-pulls, pull-details or CI stages per affected member.
Unread permissions carry `{unreadable: 'repository-budget-stopped'}` on every member with matching permissions-stage
limits; this needs the named budget remedy, never a new grant. Authentication loss, cancellation and supersession
still refuse the whole result. No earlier issue core commits separately.

Repository delivery is closed-as-completed with the shared exclusions; Lead Time is created to that closure,
and arrivals/backlog mean filed issues. Board columns and stage history are unavailable.
Linked pull requests provide Review-line, revert and CI evidence; their bodies stay transient in Rust. Missing
Issues/Pull requests access or account-specific Checks, Actions and Commit statuses grants can limit that
evidence. Repository reads save and reuse final CI verdicts on the device and keep no automatic retry, so reload
manually after a reported budget reset; the reload reuses what was saved. The merged pull request count reports coverage and current visible links; pull requests never become
delivery rows. [The architecture contract](ARCHITECTURE.md#the-desktop-github-repository-read) owns the read,
permissions, summary and failure details. The repository fixture is synthetic; live installed-grant query
compatibility remains unverified.
Stage-dependent outputs carry the common reason. The headline notice suggests loading an accessible Project with a
Status field and notes that earlier stage history may still be unavailable. Current blocked labels are OPEN issues
with calendar age since filing, and native/default label types remain useful without an editor. A local Snapshot preserves the issue
inputs, each repository’s identity and installation, coverage, quality evidence and named quality limits, and reopens offline with the
same source limitations. Combined Snapshots retain the ordered members and an independent repository count,
including empty members; missing or corrupt members refuse restoration without replacing the current dataset.
Saved inputs and view settings stay frozen; clock-dependent derived values use the current clock. Existing Project
and Jira Snapshots keep their restore paths. The header names `GitHub repository · owner/repository` for one or
`GitHub repositories · owner/a, owner/b` for several, in inventory order; its eject returns
to Choose repository with the dataset retained. [Architecture](ARCHITECTURE.md#the-desktop-github-repository-read)
owns the source contract and unavailable views.

A GitHub App reads only the accounts it is installed on: an organisation-owned Project needs the app
installed on the organisation, and a personal-account repository needs it installed on that personal
account too.

A GitHub App has no permission over a **user-owned** Project: the Projects permission is an
organisation permission, so a personal installation never carries it. A Project Status event on an
issue whose board is a user-owned Project reads with Issues alone, but asking it to name its Project
is refused (`FORBIDDEN` at `...timelineItems.nodes.N.project`).
Flowgauge reads Project history from the Project's own items. It supports organisation Projects with
the app installed there.

## The smoke beacon (`FLOWGAUGE_SMOKE=1`)

The OS webview is **not** Chromium, so the Playwright suite proves nothing
about the shell; `npm run tauri:smoke` provides the required real-shell check.
`src-tauri/src/smoke.rs` carries
an opt-in probe that evals JS in the live webview: it **polls until the page
and the four inlined libs are actually ready** (up to 20 s — webview boot
slows the pass, never fakes a failure; there is no longer a CDN fetch to wait
on), records `typeof Chart/Papa/Dexie` and
`window.__TAURI__` presence, then drives the app's own `loadSampleData()`
(fetch → `parseCSVFromText` → full render) and counts `state.rows`, KPI tiles
and live canvases. It then invokes `usage_extent` with open 0, which no page open uses, and records `usageExtent`:
the answer's type and its Turn count, or on a rejection the code and `regenerateRunning`, read from
`state.usage.regenerating` just before the read. `usage_extent` answers `busy` while the startup regenerate migrates
history or scans with no store yet, and that run's length follows the transcript history, so the probe does not wait
for it: `busy` while it runs is expected, and `busy` with none running is a failure. Only then does it open Usage
as a restored tab, not as a reader's click, so the probe never starts usage on the machine running it, and poll up to 45 s for the view's state, recorded as `usageView`:
`figures` with its tile count, `empty-range`, the failure's `kind`
(from `state.usage.unreadable`), `no-turns`, `waiting` while the view waits on the
lock, `mounting` while its figures or empty-range message are still being built, or `pending` when none arrives. Both
record types, counts and state names only, never file content. A pass reads
`usageExtent.type` `[object Object]` with a numeric `turns` and `usageView.state` `figures`; on a machine without
the store it reads `usageExtent.error` `no-usage-file` and `usageView.state` `no-usage-file`.
A `busy` read with `regenerateRunning` `true` (the start-up regenerate holds the lock) passes with a settled view, but it proves only that such a run was under way: the store's extent crosses IPC into the page only in a
run whose read answers it.
The probe emits `smoke-progress` and `smoke-result` from the page, and the static capabilities grant it no
emit, so `install_smoke_beacon` adds a runtime capability `smoke-beacon` on the `main` window with
`core:event:allow-emit` once its `FLOWGAUGE_SMOKE=1` gate passes; a failure to add it prints `SMOKE-ERROR` and exits 1,
and a normal run never holds it. The result is emitted over the core event channel and
printed as one `SMOKE-RESULT {…}` line. The Rust listener then judges the usage
checks and a disconnected `github_usage_pull_requests` invocation that must reject with `not-connected`.
The usage checks accept `usageExtent.type` `[object Object]` with a numeric `turns` and `usageView.state` `figures`,
`empty-range` or `no-turns`, or `usageExtent.error` `no-usage-file` with
`usageView.state` `no-usage-file`, or `usageExtent.error` `busy` with `regenerateRunning` `true` and `usageView.state`
`figures`, `empty-range` or `no-turns`, → **exit 0**; anything else, including a `waiting` or `mounting` view, a
missing key, an unparseable payload, a `usageView.error`, `busy` with no regenerate running, or any other
`usageExtent.error`, prints one `SMOKE-FAIL <reason>` line → **exit 1**. Before it, the probe
prints a `SMOKE-PROGRESS {step, ms, …}` line at each step boundary
(`sample-done`, `usage-read-start`, `usage-read-done`, `usage-view-click`,
`usage-view-settled`), carrying counts,
sizes, state names and milliseconds since the probe started, so a run that
times out still names the step that wedged. An 85 s watchdog turns
any silent failure (eval error, emit rejection, wedged boot) into
`SMOKE-ERROR …` on stderr → **exit 1**, so a scripted/CI run can never hang.
The usage checks cost every smoke run a 10 s view poll, one extra read of the store's extent,
and one disconnected native IPC call, all inside the 85 s watchdog. They go when a release-build test drives `usage_extent` and the
Usage view in the real webview, or when `usage_extent` stops crossing IPC.
The listener's unit verdict tests do not prove runtime command registration; that requires the real desktop
smoke and its disconnected command reply.
The custom Jira Rust commands now ship. The `FLOWGAUGE_SMOKE` probe is debug-only
and absent from release binaries, so it is run through `tauri dev`; rationale in
`src-tauri/src/smoke.rs`.

### Timing a live load

`FLOWGAUGE_SMOKE_LIVE` names one target: `jira:<site>/<KEY>` or `jira:<site>/<KEY>/<board id>`,
`github-project:<Project address>` or `github-repository:<owner>/<name>`. The run opens a private page store, so no
remembered source loads at launch to skew the timing and the run does not replace the installed app's remembered
source. Your saved sign-ins are the ordinary ones: any renewal during the run rotates them as a normal launch does. A
run that reports a result has waited for both startup restores and every read it started. Before it exits it waits, up
to two minutes for Jira and then up to two more for GitHub, until any sign-in renewal or save in progress has been
saved; if a save failed or cannot be confirmed in that time it prints `SMOKE-FAIL "credential-save-unconfirmed"` and
stays open; close it yourself, and the next launch's restore reports whether the sign-in was saved. This also happens
when GitHub's sign-in is renewed as the run starts but GitHub cannot confirm the account: the renewed sign-in is saved
anyway, and the run does not count that save as confirmed. A run with no result after 30 minutes goes through the
same sign-in wait and then prints `SMOKE-FAIL "watchdog"` and exits, even while a read is still running. A repository
load skips the size confirmation and spends that one load's GitHub allowance. It prints `SMOKE-LIVE` with
`loadMs` and the rendered counts and exits 0, or one `SMOKE-FAIL` with a fixed reason and exits 1. Close the installed
app first: a second Flowgauge hands over to the running one and exits 0 with no line, so a run without exactly one
`SMOKE-LIVE` line has no result.
