---
description: Deploy your own Cloudflare Worker Jira OAuth relay and build the Flowgauge desktop app to sign in through it.
---

# Self-host the Jira sign-in relay

Atlassian's Jira Cloud OAuth 2.0 three-legged OAuth (3LO) flow requires a confidential `client_secret` that must never be shipped inside a desktop binary. Flowgauge uses a small Cloudflare Worker relay that injects your credentials server-side to exchange authorization codes and refresh tokens, and never receives Jira board or issue data.

Use this guide to deploy your own relay under your own Atlassian app and Cloudflare account, then compile a desktop build that signs in through it.

## Starting state and prerequisites

- **Cloudflare account and Wrangler command-line interface (CLI)**: authenticated in your terminal (`npx wrangler login`) with permission to deploy Workers and manage secrets.
- **Atlassian Developer Console account**: access to create an OAuth 2.0 (3LO) integration.
- **Desktop build toolchain**: Node.js, Rust, and platform libraries installed as described in [Build Flowgauge from source](BUILD-FROM-SOURCE.md).

## Step-by-step setup

Run the Wrangler commands in steps 2–4 from `workers/`, and the build commands in step 5 from the repository root.

1. **Register an Atlassian OAuth 2.0 (3LO) app.**
   In the Atlassian Developer Console, create a new OAuth 2.0 (3LO) integration:
   - Set the exact callback URL to `http://127.0.0.1:8117/callback`.
   - Enable the three scopes `read:jira-work`, `read:jira-user`, and `offline_access`.
   - Save the public **Client ID**. Keep the **Client Secret** strictly for Cloudflare Worker secrets in step 3—never put it in your desktop build, configuration files, or git.

2. **Create your self-hosted Worker configuration.**
   Copy `workers/wrangler.oauth.toml` to a new file named `wrangler.oauth.self-hosted.toml` inside `workers/` and edit three settings:
   - Change `name` to your own Worker name (do not reuse `flowgauge-oauth`).
   - Keep `main = "oauth-relay.js"` and both `[[ratelimits]]` bindings: `OAUTH_RATE_LIMITER` (`20` requests / `60` seconds per Internet Protocol (IP) address) and the required `OAUTH_UPSTREAM_LIMITER` (`60` requests / `60` seconds shared per Cloudflare location).
   - Assign two distinct positive-integer `namespace_id` values that are unique across all rate-limit bindings in your Cloudflare account.

3. **Deploy the Worker and store your Atlassian secrets.**
   From `workers/`, always pass `-c wrangler.oauth.self-hosted.toml` explicitly—never run a bare `npx wrangler deploy`, which targets the default config file in `workers/` instead of the Jira relay:

   ```bash
   npx wrangler deploy -c wrangler.oauth.self-hosted.toml
   npx wrangler secret put ATLASSIAN_CLIENT_ID -c wrangler.oauth.self-hosted.toml
   npx wrangler secret put ATLASSIAN_CLIENT_SECRET -c wrangler.oauth.self-hosted.toml
   ```

   Enter the public Client ID at the first prompt and the Client Secret at the second. Until both secrets are stored, valid token grants fail with HTTP 500.

4. **Verify the deployed Worker safely.**
   Probe your deployed HTTPS Worker URL with a disallowed grant type so no authorization code is spent and Atlassian is not called:

   ```bash
   curl -sS -i -X POST "https://YOUR-WORKER.workers.dev" \
     -H "Content-Type: application/json" \
     -d '{"grant_type":"password"}'
   ```

   Expect **HTTP 400**, confirming the Worker is live and enforcing its grant-shape allowlist before contacting Atlassian.

5. **Build the desktop app against your relay.**
   Before distributing a fork, update the bundled disclosure and revoke instructions in `src/shell/03-shell.html` and `src/script/01-live-connect.js` to name your relay and registered app, then run `npm run build` to regenerate `index.html`.

   From the repository root, compile the release bundle with both environment variables set:

   ```bash
   FLOWGAUGE_JIRA_RELAY_URL='https://YOUR-WORKER.workers.dev' \
   FLOWGAUGE_JIRA_CLIENT_ID='YOUR_PUBLIC_CLIENT_ID' \
   npm run tauri:build
   ```

   **Build-time validation rules:**
   - Both `FLOWGAUGE_JIRA_RELAY_URL` and `FLOWGAUGE_JIRA_CLIENT_ID` must be set together. With both unset the build succeeds without browser sign-in; there is no fallback relay.
   - `FLOWGAUGE_JIRA_RELAY_URL` must be a valid `https://` URL with a non-empty host and no credentials (`@`), query string, fragment, backslashes, control characters, or whitespace.
   - `FLOWGAUGE_JIRA_CLIENT_ID` must be non-empty printable ASCII with no spaces.

6. **Verify sign-in and persistence end-to-end.**
   - Quit every running copy of Flowgauge first; the single-instance lock can otherwise focus an already-open build instead of launching yours.
   - Open your build, choose **Connect with Jira**, and confirm the Atlassian consent screen names your registered app.
   - Approve access, load a Jira project, quit, and relaunch to confirm the saved sign-in restores. Saved Jira sign-ins are isolated per relay URL and Client ID pair: changing either requires a fresh sign-in and keeps any official build's saved sign-in separate.

## Configuration and HTTP status reference

| Component or setting | Requirement |
|---|---|
| Callback URL | Exact `http://127.0.0.1:8117/callback` (loopback port `8117`) |
| Atlassian scopes | `read:jira-work`, `read:jira-user`, `offline_access` |
| `OAUTH_RATE_LIMITER` | `20` requests / `60` s per IP (`CF-Connecting-IP`), fails open if absent or erroring |
| `OAUTH_UPSTREAM_LIMITER` | `60` requests / `60` s shared per Cloudflare location; **required** (missing binding returns HTTP 500) |
| Allowed relay grants | `POST /` JSON with `grant_type: "authorization_code"` (loopback `redirect_uri`) or `grant_type: "refresh_token"` |

## Refusal, error, and recovery states

| Error or HTTP status | Cause | How to recover |
|---|---|---|
| Build fails on `FLOWGAUGE_JIRA_*` validation | Only one variable set, URL not clean `https://` without credentials/query/fragment/whitespace, or Client ID has spaces/non-ASCII | Export both valid variables together and re-run `npm run tauri:build` |
| **Connect with Jira** says "This copy of Flowgauge was built without Atlassian sign-in. Connect with email + API token instead." | The build had neither `FLOWGAUGE_JIRA_*` variable set | Rebuild with both variables as in step 5 |
| **HTTP 400** from relay | Malformed JSON, unsupported `grant_type`, missing fields, or non-loopback `redirect_uri` | Expected for the step 4 probe; during sign-in, verify the Worker runs unmodified `oauth-relay.js` |
| **HTTP 429** with `X-Flowgauge-Rate-Limit-Source: relay` | Per-IP cap (`20/60s`) or shared location upstream cap (`60/60s`) exceeded | Wait 60 seconds and retry, or adjust limits in your self-hosted config for shared office IPs |
| **HTTP 500** from relay | `ATLASSIAN_CLIENT_ID`, `ATLASSIAN_CLIENT_SECRET`, or required `OAUTH_UPSTREAM_LIMITER` binding is missing | Set both Wrangler secrets and confirm `OAUTH_UPSTREAM_LIMITER` is in `wrangler.oauth.self-hosted.toml`, then redeploy |
| **HTTP 502** from relay | Atlassian's token endpoint was unreachable/unreadable, or its response echoed the client secret (withheld) | Check Atlassian service status and your registered credentials, then retry |
| 120-second callback timeout or port `8117` conflict | Sign-in did not finish within 120 seconds, or another local process holds `127.0.0.1:8117` | Close any process using port `8117`, click **Connect with Jira**, and approve within 120 seconds |

## Residual risk and privacy boundary

Atlassian 3LO does not yet support Proof Key for Code Exchange (PKCE), so your self-hosted relay exchanges any valid loopback authorization code or refresh token presented to it. Keep its URL private to your builds, monitor Cloudflare observability logs and per-IP rate limiting (which see caller IPs), and read the full risk analysis in [Trust perimeter](ARCHITECTURE.md#trust-perimeter); the Worker itself declares no storage binding and never logs tokens or receives Jira board data.

## Where to go next

- [Build Flowgauge from source](BUILD-FROM-SOURCE.md) covers prerequisites, platform installers, and unsigned-build troubleshooting.
- [Privacy](PRIVACY.md) describes how Flowgauge stores Jira refresh tokens locally and how to disconnect or revoke access at Atlassian.
- [Credentials and the authentication epoch](ARCHITECTURE.md#credentials-and-the-authentication-epoch) explains startup restore ordering, token rotation, and stale-work cancellation in the desktop shell.
