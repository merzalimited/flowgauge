---
description: Connect Flowgauge Desktop to Jira Cloud or GitHub Projects and repositories, confirm workflow status categories, manage offline copies, and recover from common sign-in or read errors.
---

# Connect Jira and GitHub

Use this guide to connect Flowgauge Desktop to Jira Cloud or GitHub, load a board, project, organisation Project, or repository set, confirm workflow status categories, and recover from sign-in, permission, rate-limit, or storage errors. The view tabs, Usage included, appear once a board loads.

**Starting state:** Flowgauge Desktop open at **Connect a source** with network access to Atlassian or GitHub. For token custody, offline retention, and revocation links, read [Privacy and terms](PRIVACY.md); for transport boundaries, read [Live connect and desktop](ARCHITECTURE.md#live-connect-and-desktop).

## Connect to Jira

Open the **Jira** tab under **Connect a source** and pick a read-only sign-in method:

- **Connect with Jira (OAuth):** Browser sign-in through Flowgauge's token-exchange relay. Loads work items by project and infers workflow stages from issue status history.
- **Manual email + application programming interface (API) token:** Talks directly to your Jira site without drawing on Flowgauge's shared OAuth Jira allowance. Lists Agile boards under a project and imports board columns and status categories.

### Option A: Connect with Jira (OAuth)

1. Click **Connect with Jira**. Flowgauge listens on `http://127.0.0.1:8117/callback` and opens Atlassian three-legged OAuth (3LO) in your browser requesting `read:jira-work`, `read:jira-user`, and `offline_access`.
2. Approve access within 120 seconds. The relay handles token exchange and renewal only and never sees board data. (To run your own relay, see [Self-host the Jira sign-in relay](SELF-HOSTED-JIRA-RELAY.md).)
3. On multi-site accounts, pick a site under **Choose a Jira site** and click **Connect to this site**.
4. Pick a project under **Choose a project** and click **Load project**—or use **Or enter a project key** if projects cannot be listed or a board spans projects.

### Option B: Manual email + API token

1. Fill in **Jira site** (`your-team.atlassian.net`), **Jira account email**, and **Jira API token**, then click **Connect**.
2. Pick a project under **Choose a project**, then pick an Agile board under **Choose a board** and click **Load board**—or enter a key under **Or enter a project key** and click **Load project**.

### Confirm stages, refresh, and disconnect (Jira)

- **Confirm stages:** First load shows an inline banner—click **Looks right** to accept, or **Review setup** to adjust statuses in **Edit workflow stages** (see [Check workflow stages and status categories](DESKTOP-FIRST-RUN.md#4-check-workflow-stages-and-status-categories) for the full stage-editor rules).
- **Board chip menu:** Open the board chip in the view strip for **Refresh board** (non-destructive; cancel or error keeps the loaded board), **Change project / board…**, **Copy diagnostics** (redacted log tail), or **Disconnect**.
- **Offline copies, Snapshots, and revocation:** Every load saves an offline copy under **Boards**; **Tools → Snapshots** freezes a dataset and filters under a name. **Disconnect** clears the saved sign-in and offline copies. Disconnect locally first before revoking in Atlassian connected apps or API token settings ([the live Jira connection](PRIVACY.md#the-live-jira-connection-desktop-app)).

### Troubleshooting Jira connections

| Problem | Cause | Recovery |
|---|---|---|
| Port `8117` busy | Another sign-in or process holds `127.0.0.1:8117` | Close the other sign-in or release port `8117`, then retry |
| Browser did not open or 120s timeout | Consent missed the 120-second window or browser did not launch | Retry promptly, or use manual email + API token |
| Consent denied or no accessible site | Sign-in cancelled or account lacks Jira access | Confirm access with a Jira administrator, retry, or use an API token |
| Rate limit or shared OAuth allowance exhausted | Relay or Atlassian request budget reached | Wait until the shown reset time, click **Disconnect and use an API token**, or [self-host the relay](SELF-HOSTED-JIRA-RELAY.md) |
| Saved sign-in rejected or expired | Renewal token expired or credentials revoked | Reconnect with **Connect with Jira** (or a new API token), or click **Forget saved sign-in** |
| Linux saved sign-in resets on restart | Operating system (OS) lacks a persistent Secret Service keyring | Unlock or enable GNOME Keyring or KWallet and reconnect; session-only use still works ([Linux troubleshooting](BUILD-FROM-SOURCE.md#refusal-troubleshooting-and-recovery)) |
| No projects listed or multi-project board | Projects unlisted or board spans projects | Enter the key under **Or enter a project key** and confirm stages after load |
| Partial pull or missing issue history | Some items failed (permissions, rate limits, network) | Open the notification bell (**Notes on this data**) for counts and causes, fix access or wait, click **Refresh board**; use **Copy diagnostics** for bug reports |

## Connect to GitHub

### Prerequisite: Install the Flowgauge Desktop GitHub App

Install **Flowgauge Desktop** on the GitHub organisation (required for Projects) and/or your account and repositories. Read-only permissions:

- **Organization:** `Projects: Read-only`
- **Repository:** `Metadata`, `Issues`, `Pull requests`, `Checks`, `Actions`, `Commit statuses`, `Deployments` — all `Read-only`; `Contents: No access`

### Sign in with GitHub (Device Flow)

1. Open **GitHub** under **Connect a source** and click **Connect with GitHub**.
2. Copy the device code, open `https://github.com/login/device`, and approve access (connects directly to GitHub; no relay server).
3. Flowgauge saves the renewal credential in OS secure storage and auto-renews the 8-hour token. Once signed in, the view-strip chip **GitHub · `<login>`** offers **Check sign-in** and **Disconnect**.

### Load an organisation Project or repositories

- **Organisation Project (stage metrics + engineering flow):**
  1. Under **Paste a Project board address**, enter `https://github.com/orgs/<org>/projects/<number>` and click **Load Project**.
  2. Flowgauge reads fields, work items (including archived), and Status history first so the dashboard opens immediately, then streams merged pull requests (PRs), reviews, deployments, and continuous integration (CI) verdicts in the background.
  3. Confirm stages with **Looks right** or **Review setup**. For work items without a GitHub Issue Type, open **Map labels** in the *What this Project read measures* banner (or **Filters → Edit label types…**).
  4. For a replacement Project continuing an earlier board, use **Continue copied board** first ([Copied GitHub Project history](GITHUB-CONTINUATION.md)).
- **Repositories (issues + engineering flow, no stage history):**
  1. Click **Choose repository**, select up to 100 repositories, and click **Load repository** / **Load N repositories**.
  2. A size check runs first; issue loads across the selected repositories cap at 100 GitHub requests with 50 in reserve (see [the GitHub connection](PRIVACY.md#the-github-connection-desktop-app) for PR review and deployment read limits).
  3. Repository loads read all filed issues without board columns or stage history, so stage metrics (**Cycle Time**, **Wait Time**, **Active Time**, **Flow Efficiency**, **Work Item Age**, Cumulative Flow Diagram) show as unavailable while **Lead Time**, **Throughput**, PR reviews, deployments, and CI signals work ([Cycle Time availability](METRICS.md#cycle-time-availability), [Engineering flow](METRICS.md#engineering-flow)).

Successful loads save offline copies under **Boards**. **Disconnect** removes the local token and offline copies, and tries to clear the CI cache and cached Usage PR list; revoke upstream in `GitHub Settings → Applications → Authorized GitHub Apps` ([the GitHub connection](PRIVACY.md#the-github-connection-desktop-app)).

### Troubleshooting GitHub connections

| Problem | Cause | Recovery |
|---|---|---|
| Device code expired or cancelled | Code timed out or sign-in cancelled on GitHub | Click **Connect with GitHub** for a fresh code |
| Personal Project URL (`github.com/users/.../projects/...`) refused | GitHub Apps cannot read personal Projects | Move the Project to an organisation, or use **Choose repository** (without stage history) |
| App not installed, HTTP 403, or no granted repos | **Flowgauge Desktop** missing or account lacks access | Install **Flowgauge Desktop** on the org/account, check access, then **Disconnect** and **Connect with GitHub** again |
| Missing optional permissions (`Checks`, `Commit statuses`, `Actions`, `Deployments`, `Issues`, `Pull requests`) | Read permission not approved on installation | Ask the org/account owner to approve the permission, re-authorise, and reload |
| Issues disabled, >100 repos, or duplicate installation | Issues turned off or selection exceeds limits | Enable Issues or adjust selection (one installation per repository, max 100) |
| Rate limit or Flowgauge read budget reached | 100-request repo cap or hourly API budget exhausted | Wait for the shown reset time and reload (open Projects retry owed CI verdicts once after reset), or select fewer repositories |
| Sign-in expired, revoked, or keyring clear failed | Token ended, or OS secure store did not confirm deletion | Click **Try again** if GitHub could not confirm the saved sign-in, or reconnect with **Connect with GitHub** if it ended or was revoked; revoke in `GitHub Settings → Applications → Authorized GitHub Apps`; if deletion failed, click **Retry clearing saved sign-in** (also retried on next launch) |

## Use your own GitHub App

If you [build Flowgauge from source](BUILD-FROM-SOURCE.md), you can sign in through a GitHub App that you register instead of **Flowgauge Desktop**.

Both builds keep the GitHub sign-in in the same secure-storage entry. Before you switch to your build, choose **Disconnect** in the standard build. This also removes its GitHub offline copies.

1. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) under the account or organisation that will install it, because a [private App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private) can be installed only on the account that owns it. Set:
   - **Enable Device Flow:** on.
   - **Expire user authorization tokens:** on. Flowgauge refuses a token that does not expire.
   - **Webhook:** **Active** off.
   - **Callback URL:** empty.
   - **Permissions:** exactly those under [the install prerequisite](#prerequisite-install-the-flowgauge-desktop-github-app).
2. Install your App on the organisation, account and repositories you want to read.
3. In `src-tauri/src/github/sign_in.rs`, replace the value of `CLIENT_ID` with your App's client ID (not its App ID):
   ```rust
   const CLIENT_ID: &str = "YOUR_GITHUB_APP_CLIENT_ID";
   ```
   The placeholder fails the client ID shape test in `cargo test` until you replace it with a real ID.
4. [Rebuild](BUILD-FROM-SOURCE.md#step-by-step-build). Quit every running copy of Flowgauge before you open your build, because an open copy takes focus instead of letting yours start.
5. [Sign in](#sign-in-with-github-device-flow), and confirm that GitHub's authorisation page names your App before you approve it.

Flowgauge uses no client secret. Do not generate one for this, and never put one in the source.

## Where to go next

- [First run with Flowgauge Desktop](DESKTOP-FIRST-RUN.md) walks through the start screen, sample board, and all four flow views.
- [Import a Jira CSV](JIRA-CSV-IMPORT.md) covers offline Jira Snapshot and Status Transition imports.
- [Copied GitHub Project history](GITHUB-CONTINUATION.md) explains attaching preserved history to a replacement Project.
- [Self-host the Jira sign-in relay](SELF-HOSTED-JIRA-RELAY.md) covers running your own Atlassian OAuth app and relay Worker.
- [Privacy and terms](PRIVACY.md) details credential storage, offline copies, and revocation.
