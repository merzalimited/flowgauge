---
description: Build the Flowgauge web page and desktop installers from source on Linux, macOS, and Windows, check a change, install unsigned bundles, and troubleshoot builds.
---

# Build Flowgauge from source

Use this guide to build the Flowgauge web page, or Flowgauge Desktop installers for Linux, macOS, or Windows, from a local source checkout, and to check a change. The web page needs only Node.js. The Tauri desktop shell loads a single concatenated frontend (`index.html`) inside your operating system's native webview (WebKitGTK on Linux, WKWebView on macOS, WebView2 on Windows) with no frontend bundler or external runtime content delivery network (CDN).

## Prerequisites

| Requirement | Details |
|---|---|
| **Node.js** | Version `>=26.13.1` (declared in `package.json`). |
| **Rust** | Install via [rustup](https://rustup.rs/). Running Cargo inside `src-tauri/` automatically honours `src-tauri/rust-toolchain.toml` (currently `1.98.1`). |
| **macOS toolchain** | Xcode Command Line Tools (`xcode-select --install`). |
| **Windows toolchain** | Microsoft Visual Studio C++ (MSVC) build tools. The Nullsoft Scriptable Install System (NSIS) installer fetches Microsoft's WebView2 bootstrapper automatically at install time if WebView2 is absent; the Visual C++ runtime is linked statically into `flowgauge.exe` so target machines need no Visual C++ Redistributable (only the standard Windows Universal C Runtime). |
| **Linux system libraries** | WebKitGTK 4.1 development libraries (GTK3). See the package install commands below. |

Install the Linux system packages before your first desktop build:

- **Debian or Ubuntu:**
  ```bash
  sudo apt update
  sudo apt install git ca-certificates xz-utils pkg-config libwebkit2gtk-4.1-dev build-essential curl wget file libssl-dev librsvg2-dev
  ```
- **Arch Linux or Omarchy:**
  ```bash
  sudo pacman -S --needed webkit2gtk-4.1 base-devel curl wget file openssl librsvg
  ```

## Step-by-step build

Run all commands from the repository root unless noted otherwise.

1. **Install JavaScript dependencies.**
   ```bash
   npm ci
   ```
   Use `npm install` instead if you are updating `package.json` locally.

2. **Build the embedded frontend (`index.html`).**
   ```bash
   npm run build
   ```
   This deterministically byte-concatenates the source pieces under `src/` into `index.html` with no bundler and zero external runtime requests. The desktop development shell (`npm run tauri:dev`) reads this file directly; if you edit any file under `src/`, run `npm run build` again before restarting `npm run tauri:dev` or packaging a desktop release.

3. **Run the desktop development shell (optional).**
   ```bash
   npm run tauri:dev
   ```
   This launches the desktop window against the unminified `index.html` for fast local iteration. The first run compiles the Rust dependency tree and takes several minutes; subsequent runs compile incrementally. After editing files under `src/`, run `npm run build` and restart `npm run tauri:dev` so the staged frontend refreshes.

4. **Build a release desktop bundle.**
   First check the Rust notices the bundle ships, and stop if this fails, because `npm run tauri:build` does not check them itself:
   ```bash
   npm run licenses:rust
   ```
   ```bash
   npm run tauri:build
   ```

   **Connect with Jira** needs two build settings, `FLOWGAUGE_JIRA_RELAY_URL` and `FLOWGAUGE_JIRA_CLIENT_ID`, which name a sign-in relay and Atlassian app you run; [Self-host the Jira sign-in relay](SELF-HOSTED-JIRA-RELAY.md) sets them up. Leave both unset if you do not need it: the build works, **Connect with Jira** is refused, and connecting to Jira with an email and API token, CSV upload and GitHub all still work. `npm run tauri:dev` follows the same rule.

   `npm run tauri:build` minifies the frontend into `dist/index.html`, stages only the allowed assets, and compiles release bundles under `src-tauri/target/release/bundle/<format>/` for your current operating system:
   - **macOS**: emits `.app` and `.dmg` bundles for your host architecture (for example Apple Silicon `aarch64`). To build a **Universal** (Intel + Apple Silicon) macOS bundle, add the Intel target from inside `src-tauri/` so it installs onto the pinned toolchain, then build from the repository root:
     ```bash
     cd src-tauri && rustup target add x86_64-apple-darwin
     cd .. && npm run tauri:build -- --target universal-apple-darwin
     ```
   - **Windows**: emits the NSIS installer (`-setup.exe`).
   - **Linux**: On Ubuntu 22.04, run `npm run tauri:build -- --bundles deb`. This route is verified from a clean Ubuntu 22.04 with only the packages above. The AppImage route is not covered by that check. By default, `npm run tauri:build` emits both `.deb` and `.AppImage` bundles. Pass `-- --bundles deb` or `-- --bundles appimage` to build only one format:
     ```bash
     npm run tauri:build -- --bundles deb
     npm run tauri:build -- --bundles appimage
     ```

## Build the web page

1. Follow steps 1 and 2 above (`npm ci`, then `npm run build`).
2. Open `index.html` in a browser.

To write the minified copy to `dist/`, with its licence and notice files, run:

```bash
node scripts/build-demo.mjs
```

## Check a change

`index.html` is generated from `src/` and committed. After any change under `src/`, run `npm run build` and commit `index.html` with the change. After merging or rebasing, run `npm run build` again and commit `index.html`, because Git cannot combine two built pages.

`npm run test:scripts` and `npm test` need a git checkout with at least one commit, because some of their checks read the committed `index.html` (`HEAD:index.html`). A source archive without git history is not enough.

`npm test` needs a POSIX shell, so it does not start in npm's default shell on Windows. Running it natively on Windows is unverified.

| Command, from the repository root unless noted | What it checks |
|---|---|
| `npm run lint` | ESLint rules over `index.html`, the scripts and the Workers |
| `npm run typecheck` | Types in the page code, scripts, Workers and tests |
| `npm run test:scripts` | Node tests of the build scripts and the logic they cover |
| `npx playwright install-deps chromium` | No check: on Debian or Ubuntu only, installs the browser's system packages, and asks for administrator rights |
| `npx playwright install chromium` | No check: downloads the browser that `npm test` drives; run it as your normal user |
| `npm test` | Browser tests of the page in Chromium |
| `npm run licenses:rust` | The committed Rust notices match the crate lockfile and are still bundled |
| `cargo test --locked`, from `src-tauri/` | The desktop shell's Rust tests with the locked crate versions; on Linux it needs the system libraries above |

Neither browser command is needed for the desktop build.

## Install unsigned local builds

Local source builds are unsigned (macOS `.app` bundles are only ad-hoc signed). That is expected when building from source.

| Platform | Package | How to install and open |
|---|---|---|
| **macOS** | `.dmg` / `.app` | Open the `.dmg`, drag `Flowgauge.app` to `/Applications`, then clear the Gatekeeper quarantine attribute with `xattr -cr /Applications/Flowgauge.app` (or right-click the app and choose **Open**). |
| **Windows** | `-setup.exe` | Run the installer. When SmartScreen shows "Windows protected your PC", choose **More info**, then **Run anyway**. An internet connection is needed only if Windows must fetch WebView2; no Visual C++ Redistributable is required. |
| **Linux (Debian/Ubuntu)** | `.deb` | Run `sudo apt install ./Flowgauge_<ver>_amd64.deb`. Uses your system's WebKitGTK package, so engine security updates arrive through your distribution. |
| **Linux (AppImage)** | `.AppImage` | Requires glibc 2.39 or newer (for example Arch/Omarchy, Ubuntu 24.04+, or Fedora 40+). Run `chmod +x Flowgauge_<ver>_amd64.AppImage` and launch it. Unlike the `.deb`, an AppImage bundles WebKitGTK and GTK3 as they stood at build time. If FUSE reports an error, run with `--appimage-extract-and-run` or install `libfuse2`. |

## Refusal, troubleshooting, and recovery

| Symptom or refusal | Cause | How to recover |
|---|---|---|
| Release build refuses a missing or raw frontend | The release guard fails closed whenever `dist/index.html` is absent or still contains HTML comments | Always build release bundles with `npm run tauri:build`. Never distribute a `tauri build --debug` bundle: debug bundles embed the raw page and bypass the release guard. |
| Cargo fails to compile `time 0.3.48` (conflicting `From` implementations) | A blanket `cargo update` upgraded `time` past its pinned `0.3.47` lockfile version | Inside `src-tauri/`, run `cargo update time --precise 0.3.47`, then re-run `npm run tauri:build`. |
| **Connect with Jira** says "This copy of Flowgauge was built without Atlassian sign-in. Connect with email + API token instead." | The build had neither `FLOWGAUGE_JIRA_RELAY_URL` nor `FLOWGAUGE_JIRA_CLIENT_ID` set | Connect with an email and API token, or [set up your own relay](SELF-HOSTED-JIRA-RELAY.md) and rebuild with both settings. |
| Linux window opens blank or flickers | WebKitGTK GPU or compositor interaction (especially on NVIDIA) | Work through these fixes in order until rendering is clean: (1) on NVIDIA, verify kernel parameter `nvidia_drm.modeset=1`; (2) launch with `__NV_DISABLE_EXPLICIT_SYNC=1`; (3) launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1` (slower rendering); (4) as a last resort, launch with `WEBKIT_DISABLE_COMPOSITING_MODE=1`. |
| Double-clicking the window header does not maximise on Omarchy / Hyprland | Hyprland tiles windows and suppresses app maximise requests (`suppress_event = "maximize"`), so Flowgauge shows a close-only bar | Use Hyprland's or Omarchy's own window-maximise shortcut instead. |
| Saved Jira or GitHub sign-ins do not persist across restarts on Linux | The desktop session exposes a temporary rather than persistent Secret Service keyring collection | Configure a persistent Secret Service collection (such as a persistent GNOME Keyring collection) so saved sign-ins survive daemon restarts. |

## Third-party source and relinking

`package-lock.json`, `src-tauri/Cargo.lock` and `vendor/vendor.lock.json` fix the versions of the npm packages, Rust crates, and vendored browser libraries and fonts.

- **Vendored browser libraries:** `vendor/` holds each library file and its licence, and `vendor/vendor.lock.json` records the address each file was fetched from.
- **Rust crates:** `src-tauri/THIRD-PARTY-RUST-LICENSES.txt` says where each crate's source is.

Changing a library and rebuilding is the relinking route:

- For a vendored browser library, replace its file in `vendor/`, run `node scripts/vendor-sync.mjs --regen`, then `npm run build`. The vendor integrity checks then report that the file no longer matches its recorded hash.
- For a Rust crate, point `src-tauri/Cargo.toml` at your changed copy with a [`[patch]` entry](https://doc.rust-lang.org/cargo/reference/overriding-dependencies.html), then rebuild.

What an installer package itself must carry depends on its format. An AppImage bundles WebKitGTK and GTK, whose own licence duties this guide does not settle.

## Where to go next

- [Self-host the Jira sign-in relay](SELF-HOSTED-JIRA-RELAY.md) walks through deploying your own Jira OAuth relay and compiling a desktop build pointed at it.
- [Use your own GitHub App](CONNECT-JIRA-GITHUB.md#use-your-own-github-app) points a desktop build at a GitHub App you register.
- [Architecture](ARCHITECTURE.md) explains the single-file artifact constraint, trust boundaries, and desktop native transports.
- [Privacy](PRIVACY.md) documents what Flowgauge Desktop stores locally and what network requests optional features make.
