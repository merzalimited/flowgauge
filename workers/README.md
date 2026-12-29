---
description: Understand and operate the separate Cloudflare Workers, including a self-hosted Jira sign-in relay.
---

# Workers

Out-of-band infrastructure for the hosted web app and the desktop build. These are
**not** part of the single-file `index.html` artifact — they're small Cloudflare
Workers deployed separately. This guide covers their interfaces and deployment with Cloudflare Wrangler.
Use credentials for your own Cloudflare account and the relevant services.

Four Workers live here, each with its own config file. A bare `npx wrangler deploy`
picks up `wrangler.toml` and deploys the retired signup endpoint; the other three must be
deployed explicitly with `-c wrangler.events.toml` / `-c wrangler.oauth.toml` /
`-c wrangler.relay-capacity.toml`.
Each Worker is self-contained and deploys separately.

## Retired signup endpoint (`waitlist-relay.js`)

The former signup URL stays available to return HTTP 410 Gone to old copies of
the sites. It does not read request bodies, need credentials or contact MailerLite.
Existing subscriber records stay in MailerLite. An existing Cloudflare `MAILERLITE_TOKEN`
secret, which the retired endpoint never reads, can persist after deployment until
the owner chooses to remove it.

After both sites publish without signup forms, set `SIGNUP_RELAY_URL` to your retired endpoint and deploy from `workers/`.

```bash
npx wrangler deploy -c wrangler.toml
curl -sS -i -X POST "$SIGNUP_RELAY_URL"
```

Expect HTTP 410. The probe sends no address.

## `events-relay.js` — the anonymous usage-events sink

The hosted web app (`src/script/02b-analytics.js`, live host only — the local/offline
artifact and the desktop build send nothing) POSTs a fixed event NAME to this Worker —
optionally followed by one of our own link labels — which writes them to a
Cloudflare **Analytics Engine** dataset. It exists so we can learn "did anyone upload a
CSV / run a forecast", and which of our links brought them, without touching user data:
the bright line is that only the fact an action happened, and which of OUR links it came
through, ever transits — never anything derived from the user's file, and never anything
about the user. The Worker is IP-blind by design: the caller IP is used solely as an
ephemeral rate-limit key and is never written to the dataset.

- **Secrets required:** none. It holds no token; it counts event names, each with an
  optional label naming one of our own links.
- **Bindings** (declared in `wrangler.events.toml`):
  `EVENTS` — the Analytics Engine dataset (`flowgauge_events`), load-bearing (an absent
  binding fails loud with `500`, never a silent success); `EVENTS_RATE_LIMITER` —
  optional per-IP cap (absent or erroring, the Worker fails open and runs un-limited).
- **Allowed origins:** `https://app.flowgauge.app` only; any other origin (or none,
  i.e. a non-browser caller) is rejected `403` before any dataset write.
- **Rate limit:** per-IP `20 req / 60 s` (counter namespace `"2"`).
- **Endpoint:** `POST /` with a plain-text body: one allowlisted event name
  (`csv_uploaded`, `sample_loaded`, `forecast_engaged`), optionally followed by a single
  space and one allowlisted channel label (`li`, `x`, `rkanban`, … — see
  `ALLOWED_CHANNELS`) → `204`. An unrecognised event, or a third token, → `400`, so a
  probe can't inject a new signal or free text. An unrecognised *channel* is dropped and
  the event still records, so a mislabelled link never costs an activation count.
- **The `owner` channel** is the one value on `ALLOWED_CHANNELS` that names no marketing
  link: it marks the link the owner opens the live app through, so owner testing can be told
  apart from real usage. The Worker gives it no special treatment — it is recorded exactly
  like any other label. Any exclusion of those rows happens at query time.

### Deploy / update

From `workers/`, use the explicit configuration file. A bare deploy targets the retired signup endpoint.

```bash
npx wrangler deploy -c wrangler.events.toml
```

The Analytics Engine dataset and both bindings are declared in `wrangler.events.toml`,
so the deploy wires them. See [Usage measurement](../docs/PRODUCT-RULES.md#usage-measurement) for the data boundary.

**Deploy this before shipping a page that sends channel labels.** This version accepts
both the bare `<event>` body and the labelled `<event> <channel>` one, so deploying it
early is harmless. An older deployment may match the whole body against the event
names, so it answers a labelled body with `400` and records nothing — during a
page-before-Worker window the event itself is lost, not merely its label, for exactly the
visitors the label exists to count. Nothing in the page can detect this: the beacon is
fire-and-forget and no response is ever read.

### Verify

Set `EVENTS_RELAY_URL` to the events endpoint you deployed. This probe records one event.

```bash
curl -sS -i -X POST "$EVENTS_RELAY_URL" \
  -H "Origin: https://app.flowgauge.app" \
  --data-raw "sample_loaded"
```

Expect `HTTP 204`. (This records one real `sample_loaded` event in the dataset —
harmless noise of one count.) A body off the allowlist should return `400`, and a
request without the Origin header should return `403`.

**Deploy probe — does the live Worker understand channel labels?** Send a two-token body
whose channel is deliberately *off* the allowlist:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$EVENTS_RELAY_URL" \
  -H "Origin: https://app.flowgauge.app" \
  --data-raw "sample_loaded zzz"
```

`204` confirms the deployed endpoint accepts the labelled shape. On `400`, fix the endpoint before
shipping a page that uses that shape. Read it as "204 means go", not "not-400 means go" — a
`500` (missing dataset binding) distinguishes nothing. Because `zzz` is off the allowlist
this adds one *unlabelled* count, the same harmless noise as the bare curl above, rather
than a channel-attributed row.

Two things the `204` does **not** prove, both of which need a dataset query to settle:

- **That the row landed.** `writeDataPoint` is fire-and-forget, so the Worker answers `204`
  whether or not the write succeeded. Query the dataset once after deploying and confirm a
  row exists with `blob1 = 'sample_loaded'` and an empty `blob2`. An empty string is a
  string and should store, but that is inference from the documented types rather than
  something observed; if empty blobs turn out not to store, write `null` instead.
- **That `ALLOWED_CHANNELS` is spelled correctly.** The probe deliberately uses an off-list
  value, so it exercises the parse path only. The first real labelled row is the other half
  of that proof.

## `oauth-relay.js` — the Jira OAuth (3LO) token-exchange relay

Brokers ONLY the OAuth 2.0 authorization-code and refresh-token grants for the desktop
app's Jira live-connect (`src-tauri/src/jira.rs`). Atlassian 3LO is a confidential
client: the token exchange needs a `client_secret` that must never ship inside the
desktop binary, so this Worker is the only place it lives — it injects
`client_id` + `client_secret` server-side and forwards the caller's
`code`/`refresh_token` to Atlassian's fixed token endpoint
(`https://auth.atlassian.com/oauth/token`). Board/issue data never transits it: once
the app has a token it talks to Atlassian's REST API directly. The [desktop sign-in reference](../docs/desktop-shell.md#jira-oauth-sign-in-src-taurisrcjiraoauthrs) names the scopes.

**Accepted residual risk: no Proof Key for Code Exchange (PKCE).** The relay is a public,
unauthenticated confidential-client token-exchange oracle: it holds Atlassian's `client_secret` and redeems any
valid loopback authorization code presented by a caller. A malicious local process that intercepts a victim's
single-use loopback code could redeem it here for the victim's token. PKCE is the clean fix because it binds the
code during authorization, but Atlassian 3LO does not support it (ECO-283); no relay-side nonce substitutes because
the relay is not in the authorize path, and server-side token custody would violate the relay's zero-data boundary
without closing the interception hole. The loopback flow binds `127.0.0.1` before opening the browser and
validates `state`. With persisted refresh tokens this leaves a residual risk. The app
requests `offline_access`, so a successful attack yields a rotating refresh token: renewable read-only access
until the user revokes the grant or the token goes 90 days unused, not one roughly one-hour access token. It still
requires malicious local code and must win the race against the app's immediate redemption. The relay also redeems
any refresh token presented to it, and refresh tokens transit it at startup and during native session renewal,
so a compromise of its request path would expose renewable access; the app's own copy lives in native session
memory and the operating-system credential store. When
Atlassian ships PKCE (ECO-283), adopt it and retire this acceptance.

- **Secrets required:** `ATLASSIAN_CLIENT_ID` and `ATLASSIAN_CLIENT_SECRET` — set once
  via `npx wrangler secret put <NAME>`, never committed. A deploy missing either fails
  loud with `500` rather than proceeding with blank credentials.
- **Bindings** (declared in `wrangler.oauth.toml`): `OAUTH_RATE_LIMITER` — optional
  per-IP cap (fails open when absent or erroring). `OAUTH_UPSTREAM_LIMITER` — required
  shared cap on requests reaching Atlassian: a valid grant to a deploy without it fails
  loud with `500`, and a limiter fault fails open like the per-IP cap.
- **Allowed origins:** none checked, deliberately — the caller is a native desktop app
  that sends no Origin header. The abuse controls are the per-IP rate limit, the shared
  upstream cap and the grant-shape allowlist instead.
- **Rate limit:** per-IP `20 req / 60 s` (`namespace_id = "3"`). The shared upstream cap
  is `60 req / 60 s` (`namespace_id = "4"`); beyond it the relay answers `429` marked
  `X-Flowgauge-Rate-Limit-Source: relay` without calling Atlassian. The cap is
  approximate and per Cloudflare location (60 per minute each); a strict worldwide cap
  would need a Durable Object.
- **Capacity:** the two caps are settings, not Cloudflare limits. The per-IP cap is shared by everyone behind one
  address, so an office's colleagues share it; the upstream cap protects the one Atlassian app every user of this
  relay shares. A busiest minute of 30 calls triggers a review of the upstream cap. A relay-generated HTTP
  `429` can come from either cap. If the worldwide count for that minute was under 60 calls, it points to the
  per-address cap. With sampled totals, that cause is only likely. Record refusals from Atlassian and review
  them once Atlassian states a per-app limit. The [capacity reading](#relay-capacity-readingjs--the-relay-capacity-reading)
  reports the supporting aggregates.
- **Endpoint:** `POST /` with a JSON body matching exactly one of the two brokered
  grants: `{ grant_type: "authorization_code", code, redirect_uri }` (the
  `redirect_uri` must be a loopback URL) or
  `{ grant_type: "refresh_token", refresh_token }`. Anything else → `400` before any
  upstream call. Atlassian's response is passed through unchanged; codes, tokens and
  the secret are never logged or echoed. Two relay-made `502`s, with no body: Atlassian
  unreachable or its answer unreadable, and an Atlassian answer that contains the client
  secret (withheld).
- **Privacy posture:** the Worker declares no storage binding, its own code
  writes no log line containing the code or token, and no board data can reach it — it
  forwards only the two allowlisted grant shapes to a hardcoded Atlassian endpoint.
  That covers the relay's own code, not its infrastructure: `wrangler.oauth.toml`
  enables Cloudflare observability logs and the rate limiter keys on
  `CF-Connecting-IP`, so standard request metadata including IP exists at the provider.

### Deploy / update

From `workers/`, use the explicit configuration file. A bare deploy targets the retired signup endpoint.

```bash
npx wrangler deploy -c wrangler.oauth.toml
```

The two secrets persist across deploys; set them once with
`npx wrangler secret put ATLASSIAN_CLIENT_ID` / `... ATLASSIAN_CLIENT_SECRET`.

### Verify

Set `JIRA_RELAY_URL` to the sign-in endpoint you deployed.

```bash
curl -sS -i -X POST "$JIRA_RELAY_URL" \
  -H "Content-Type: application/json" \
  -d '{"grant_type":"password"}'
```

Expect `HTTP 400` — the grant-shape allowlist rejecting an unbrokered grant proves the
Worker is up and enforcing, without spending a real authorization code or calling
Atlassian. (A full end-to-end check is the desktop app's live-connect flow itself.)

### Self-hosting the Jira relay for a desktop build

This route is for a fork maintainer using their own Cloudflare Worker and Atlassian OAuth 2.0
(3LO) app. Run the Wrangler commands below from `workers/`.

1. Register an Atlassian OAuth 2.0 (3LO) app with the exact callback
   `http://127.0.0.1:8117/callback` and enable the scopes
   `read:jira-work read:jira-user offline_access`. Record its public client ID. Its client secret
   belongs only in the Worker secret store, never in the desktop build, configuration file or repository.
2. Copy `wrangler.oauth.toml` to `wrangler.oauth.self-hosted.toml`. Give the copy a Worker `name`
   different from `flowgauge-oauth`. Keep `main = "oauth-relay.js"` and both rate-limit bindings
   `OAUTH_RATE_LIMITER` and `OAUTH_UPSTREAM_LIMITER`. Choose distinct, account-unique positive integer
   `namespace_id` values for the two bindings, also distinct from other rate-limit namespaces in your
   Cloudflare account. Keep the limits: 20 requests / 60 seconds per address and 60 requests / 60 seconds
   shared per Cloudflare location. The shared limit is approximate and applies separately at each location.
3. Deploy the new Worker, then set the two secrets for that configuration. Until both secrets are set,
   valid grants fail with HTTP 500. Enter the public client ID for the first prompt and the client secret
   for the second. The ID must match the Atlassian app registered above.

   ```bash
   npx wrangler deploy -c wrangler.oauth.self-hosted.toml
   npx wrangler secret put ATLASSIAN_CLIENT_ID -c wrangler.oauth.self-hosted.toml
   npx wrangler secret put ATLASSIAN_CLIENT_SECRET -c wrangler.oauth.self-hosted.toml
   ```

4. Probe your deployed HTTPS Worker URL without sending a real grant.

   ```bash
   curl -sS -i -X POST "https://YOUR-WORKER.workers.dev" \
     -H "Content-Type: application/json" \
     -d '{"grant_type":"password"}'
   ```

   An HTTP 400 response confirms that the Worker rejected the grant shape before contacting Atlassian.
5. From the repository root, build the desktop app with both settings. Replace the examples with the
   deployed HTTPS URL and the same public client ID stored in the Worker.

   ```bash
   FLOWGAUGE_JIRA_RELAY_URL='https://YOUR-WORKER.workers.dev' \
   FLOWGAUGE_JIRA_CLIENT_ID='YOUR_PUBLIC_CLIENT_ID' \
   npm run tauri:build
   ```

   Both settings are required together. With neither set, the build succeeds but refuses
   **Connect with Jira**; no build falls back to another relay. The URL must be HTTPS and the client ID must be nonempty
   printable ASCII without spaces. The secret is never a build setting.
6. Quit every running copy of Flowgauge before opening the new build. Launching it while another
   build is open can bring that build's window forward. Choose **Connect with Jira**, verify that the
   Atlassian consent screen names the app you registered, then approve access and load a Jira project.
   Restart and confirm the saved sign-in restores. A build's saved Jira sign-in is isolated by its
   relay URL and client ID pair. Changing either requires a fresh sign-in. The official build's
   saved sign-in stays separate. Disconnect removes the local sign-in. Revoke the corresponding
   app in Atlassian to withdraw its permission.

Before distributing a fork, update its bundled disclosure and revoke instructions to describe your
relay and registered app. `src/shell/03-shell.html` names the Flowgauge relay and app in its disclosure
and revoke copy. `src/script/01-live-connect.js` names Flowgauge in the Jira revoke instruction and
relay error copy. Run `npm run build` after editing these files to regenerate `index.html`, then run
`npm run tauri:build` with both Jira build settings as in step 5. Open the packaged app and confirm that
its disclosure and revoke instructions name your relay and app before distributing it.

## `relay-capacity-reading.js` — the relay capacity reading

Reads the Jira sign-in relay's invocation analytics (the `flowgauge-oauth` Worker) once a day and
emails the configured recipient a weekly report every Monday, plus an alert on any other day
when a relay capacity trigger is reached or the read fails. It serves no requests: its only entry is the scheduled run.

- **Schedule:** one cron, `0 6 * * *` (06:00 UTC), declared in `wrangler.relay-capacity.toml`.
- **Secrets required:** `REPORT_RECIPIENT` — the address the report goes to. It lives only in this
  secret, so no address appears in any tracked file; the `EMAIL` binding declares no
  `destination_address`.
- **Bindings** (declared in `wrangler.relay-capacity.toml`): `ANALYTICS_SQL` — the read of
  Cloudflare's invocation analytics; `EMAIL` — Email Sending, from the configured sender.
- **Prerequisite:** `flowgauge.app` is onboarded for Email Sending in Cloudflare, so the sender
  address is allowed. On the Workers Free plan Email Sending delivers only to verified addresses,
  so the recipient address is added and verified on the account.
- **Privacy posture:** the queries select only status, forward-attempt and count columns; no
  identity column is queried. Email Sending receives the recipient address from the
  `REPORT_RECIPIENT` secret for delivery, and the binding locks the sender to
  the configured sender. On the Paid plan the binding adds no recipient lock, so the
  recipient rests on the secret alone. The report body holds only validated analytics aggregates
  (counts and minute stamps), never an address, URL, header or provider error text, and
  every failure text is fixed.

### Deploy / update

Set the recipient once, then deploy, both with the explicit configuration file. A bare deploy
targets the retired signup endpoint.

```bash
npx wrangler secret put REPORT_RECIPIENT --config workers/wrangler.relay-capacity.toml
npx wrangler deploy --config workers/wrangler.relay-capacity.toml
```

The secret persists across deploys.

### Verify

In the Cloudflare dashboard open the Worker's **Cron Events** and confirm the 06:00 UTC run
succeeded, then confirm the first Monday report arrived at the recipient address. A day with no
crossing sends nothing, so an absent email on a non-Monday is not a failure.
