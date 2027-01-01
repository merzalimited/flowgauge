import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { figure, stubDesktopRuntime, INDEX_HTML, CONSTANT_CSV } from './_helpers';

// DESKTOP PRIVACY COPY: the shell ships the WEB wording
// ("runs entirely in your browser"), which is FALSE in the native Tauri app —
// it is not a browser, and a live Jira pull sends board data to Atlassian. On
// the desktop build, 25-init swaps three surfaces to machine-accurate copy (the
// empty-state privacy line, the Privacy modal intro, and the modal hosting
// bullet), and the footer note is desktop-aware inline in its render template.
// This is the anti-regression net for that honesty fix (a privacy /
// honesty fix lands with a named test in the same change). Mutation-proof:
// revert any swap → the matching "must NOT say 'in your browser' / must say
// 'machine'" assertion goes red.
//
// The desktop build is stubbed by injecting window.__TAURI__.core.invoke BEFORE
// the page script parses (the IS_DESKTOP probe reads it at parse time), exactly
// like desktop-seam.spec.ts.

const USAGE_PR_PRIVACY = "The Usage tab reads the usage file on this machine and clears its in-memory usage data when you leave the tab, keeping your filter choices and the pull request list GitHub confirmed for the chosen repository until you pick another repository, another board loads, you return to the start screen, your GitHub sign-in changes or the app quits. Your usage file, conversation text, folder paths, local branch list and token counts are never uploaded. If you choose Refresh pull requests, the app asks GitHub for the installations and repositories granted to your sign-in, then reads the selected repository's metadata, retaining its identity and default branch, and pull request identities, titles, states, dates and head repository and branch names. Those reads use the existing read-only GitHub sign-in and involve no Flowgauge server. Refreshing them automatically when Usage opens stays off until you turn it on once, and makes the same reads. The app saves that pull request list on this device under your GitHub login, so a later load can show it, marked as being updated, once GitHub confirms your sign-in can still read that repository, while it asks GitHub only for what changed or, if that list cannot be brought up to date, for the whole list again; Disconnect tries to delete it and says so if it cannot. If GitHub cannot be reached, or no GitHub sign-in is connected, a later load shows that saved list without that confirmation, marked as offline and naming the GitHub login it was saved under; with no sign-in connected, opening Usage shows it the same way, read from this device with no GitHub request. With no sign-in connected it is not shown after Disconnect, or after GitHub refuses to renew the saved sign-in or to accept it when the app checks it as it starts, until the app next starts with no Disconnect left to finish. Cost calculations remain on your machine.";
const STARTUP_PROJECT_COPY = 'When the app starts or the webview reloads, it can show the last GitHub Project’s saved copy after confirming the same GitHub account by its account ID, while it reads that Project again.';
// Frozen oracle: the native intro and hosting-note copy as it stood before the privacy intro was restructured,
// split into sentences. The restructured markup may regroup them but must keep every one.
const NATIVE_INTRO_SENTENCES = Object.freeze([
  "Flowgauge runs as a native app on your machine.",
  "No server of ours ever receives your board data: a CSV you open never leaves your machine, and your board data travels straight between your machine and the service you connected to, Atlassian or GitHub.",
  "The “Connect with Jira” sign-in step and renewal at startup and while the app stays open pass through a Flowgauge relay, which exchanges your sign-in code or renewal token for an access token and a new renewal token and never receives board data.",
  "Renewal happens shortly before Atlassian’s reported expiry, after a refused Jira call, or when the app checks a saved sign-in again while a saved copy is shown.",
  "Your Jira sign-in is saved in this machine’s secure credential store when available: the Jira site, email address and API token for a manual connection, or the Jira site and a renewal token for “Connect with Jira”.",
  "A saved connection can be restored after an app restart.",
  "When restoring it, the app automatically checks your Jira account and loads field and project information when the app starts, and may re-fetch the board you loaded last when the app starts or the webview reloads.",
  "If storage fails, the connection lasts only for this run and the app shows a warning on the Jira connect panel and in a small card over a connected Jira board, but not over a board whose sign-in Jira rejected or over a GitHub, file or Snapshot dashboard.",
  "Disconnect clears the active connection immediately; deletion from the secure store may still be pending, in which case the Jira connect panel shows a retry control.",
  "“Connect with Jira” asks Atlassian for read-only access plus offline access, which lets the app renew that access while it stays open and after you close it.",
  "Disconnect removes the saved sign-in from this machine only: the permission you gave at Atlassian stays until you revoke Flowgauge on your Atlassian account’s connected apps page.",
  "AI provider keys remain session-only.",
  "If you connect to GitHub, you sign in on GitHub’s own site with a code the app shows you, then the app reads the Project you name straight from GitHub; your GitHub sign-in is saved in this machine’s secure credential store when available, and the app renews its eight-hour read-only access directly with GitHub, and no Flowgauge server is involved.",
  "A saved GitHub sign-in is checked and renewed with GitHub automatically when the app starts, with no action from you: the app sends the saved renewal credential to github.com and checks your account with GitHub’s API.",
  "A GitHub read or check can also renew it in the background when 30 minutes or less of its access remain.",
  "These requests go only to the GitHub sign-in and API addresses the GitHub features already use.",
  "If storage fails, the GitHub connection lasts only for this run and the GitHub connect panel shows a warning.",
  "Disconnect removes the saved GitHub sign-in from this machine only: the permission stays until you revoke Flowgauge in GitHub Settings → Applications → Authorized GitHub Apps.",
  "If Disconnect cannot confirm the saved GitHub sign-in is gone, an empty file named github-restore-blocked stays in the app’s data folder so the saved sign-in is not restored, and the app tries to remove it again at each start.",
  "If the app cannot write that file either, the GitHub connect panel says so and offers Retry, and until a retry succeeds the saved sign-in can be restored at the next start.",
  "That file holds no account or token.",
  "You can choose one or more granted repositories instead of naming a Project.",
  "Choose repository lists the installations and repositories granted to your sign-in, with installation identities, repository identities and names, private and archived flags, and whether issues are enabled.",
  "A repository load reads every issue filed in each selected repository, including issues outside any Project: identity, title, current state and close reason, created, updated and closed dates, current labels, native issue type and sub-issue count.",
  "Apart from the saved CI verdicts and the saved copies of loaded Projects and repositories described here, these repository reads stay in memory unless you choose to save a local Snapshot.",
  "A repository Snapshot stores the issue inputs, each repository’s identity and installation, source coverage, typed quality evidence and named quality limits on this device.",
  "Reopening it reads only the saved Snapshot and makes no network read.",
  "GitHub credentials are never included in a Snapshot.",
  "A repository read includes no Project placement, stage history or label history.",
  "Repository reads also read linked pull request bodies transiently for the fixed Review line, pull request metadata and references, and continuous integration evidence.",
  "Bodies may contain personal content; Rust reduces them to typed evidence and never saves them or passes them to page JavaScript.",
  "Repository loads save each merged pull request’s final CI verdict, with its identifier and merge time and your login, on this device and reuse it on later loads; Disconnect tries to delete it and says so if it cannot.",
  "They have no automatic CI retry; reload the repository after the reported budget reset.",
  "Before a combined read, the app checks GitHub’s fixed rate-status endpoint.",
  "Choose up to 100 repositories.",
  "Combined reads stop after 100 GitHub requests and keep 50 requests or points in reserve.",
  "All selected issue inventories are read before additional pull request checks.",
  "Remaining requests are used for those checks; any limits are named for each affected repository.",
  "An incomplete issue inventory never replaces your current dataset.",
  "An issue inventory that fails, is capped or is incomplete is named and the previous dataset is kept.",
  "The merged pull request inventory reads only identities, merge dates, repository identities and current closing issue references, newest-created first, up to ten pages of 100.",
  "Only the coverage and count of pull requests without a visible closing issue are retained from this inventory and can be included in a local Snapshot.",
  "This inventory read never requests pull request bodies.",
  "After the issues load, the app makes a separate pull request review read of up to 300 more GitHub requests, keeping the same reserve: it checks GitHub’s remaining hourly allowance, confirms each selected repository is still one the app may read, and reads, for each selected repository, the newest 200 pull requests with their identities, numbers, states, created, merged and closed dates, draft history, and each submitted review’s state and time.",
  "That read also receives who opened and who reviewed each pull request; Rust compares those account names only to leave out bot reviews and an author’s own reviews, and never saves them or passes them to page JavaScript.",
  "A repository Snapshot also stores, for each of those pull requests, its identity, number, state and dates, when it became ready for review, when it first received a review, whether it went back to draft before that review, how many times it was sent back for changes or why that could not be counted, and, when it could not be timed, why, such as an author account that could not be identified; and, for each repository, when its reviews were read, whether that read stopped at 200 pull requests and the oldest date it reached, or why its reviews could not be read and when to try again.",
  "That read then reads, for each selected repository, the newest 300 deployments with their commit, environment and creation time, the statuses of its production deployments, the newest 300 closed pull requests with their numbers, dates and merge commits, and the commit times of up to 100 deployed pull requests, at most 250 commits each.",
  "Those answers also carry the accounts GitHub attaches to them, such as who created each deployment, each closed pull request’s author, assignees, requested reviewers and who turned on auto-merge, and who wrote and committed each commit, and free text such as deployment descriptions and payloads, pull request titles, bodies, labels and branch names, and commit messages; Rust keeps only the numbers, identifiers, environment names, production flags and times it needs and drops the rest as it arrives.",
  "A repository Snapshot also stores, for each merged pull request read, its number, merge date, whether and when a production deployment shipped it and its commits' times, never a commit identifier, message, environment name or person; for each production deployment read, when it first succeeded and whether it had more statuses than were read; and, for each repository, how many deployments and pull requests were read and whether those reads stopped, or why deployments could not be read and when to try again.",
  "A Project load makes the same review read and deployment read, once its merged pull requests are read, for each repository that holds one of its issues or pull requests, under the same limits and with the same handling of accounts and free text; GitHub names those repositories in the Project read, so the check of selected repositories does not apply.",
  "Those reads cover the pull requests and deployments of those repositories whether or not they relate to the Project, and a Project Snapshot also stores each of those repositories’ identity and name and the same review and deployment evidence a repository Snapshot stores.",
  "If you start a coach conversation on the Coach tab, what goes to the AI provider or local server you chose, under your own key if it needs one, is the coach’s fired findings as it words them, including any label, status, issue type or cause name a finding mentions, its explanation cards and guides (for a Local server, only the cards for those findings and the guides it looks up), the questions you type, and the figures it computes for you, which can carry item keys, titles, issue types, statuses, assignee names, project keys, labels, dates, day figures, ages and whether an item is flagged as blocked and, when the coach looks up an item, its description, never a raw export row; none of that goes to any provider or server unless you do.",
  "Before that, only two buttons send a request: Connect checks the provider or server you chose, with your key if you gave one, and Find models asks a Local server on this computer for its model list, with no key and no board data.",
  "The Usage tab reads your own Claude Code transcripts, Codex session logs and Antigravity conversation logs, the folder each Antigravity conversation recorded, and the git settings of the folders they ran in, on this machine. The first read starts when you open the Usage tab with a board loaded; starting the app or loading a board before then reads nothing. After that, the app reads new logs each time it starts. Once the app records that you deleted your usage data, nothing is read again and the app does not listen for token reports until you press Regenerate, even if a file could not be deleted. If the delete is refused or cannot be recorded, nothing is deleted, and reading and listening can continue.",
  "It writes one usage file of token counts with each turn’s model, time, folder path, branch and repository, session start type when recorded, and the name you type if any, never conversation text.",
  "Nothing is uploaded.",
  "The Usage tab reads the usage file on this machine and clears its in-memory usage data when you leave the tab, keeping your filter choices and the pull request list GitHub confirmed for the chosen repository until you pick another repository, another board loads, you return to the start screen, your GitHub sign-in changes or the app quits.",
  "Your usage file, conversation text, folder paths, local branch list and token counts are never uploaded.",
  "If you choose Refresh pull requests, the app asks GitHub for the installations and repositories granted to your sign-in, then reads the selected repository's metadata, retaining its identity and default branch, and pull request identities, titles, states, dates and head repository and branch names.",
  "Those reads use the existing read-only GitHub sign-in and involve no Flowgauge server.",
  "Refreshing them automatically when Usage opens stays off until you turn it on once, and makes the same reads.",
  "The app saves that pull request list on this device under your GitHub login, so a later load can show it, marked as being updated, once GitHub confirms your sign-in can still read that repository, while it asks GitHub only for what changed or, if that list cannot be brought up to date, for the whole list again; Disconnect tries to delete it and says so if it cannot.",
  "Cost calculations remain on your machine.",
  "Once the usage file is started and Recording is On, and no delete is waiting for Regenerate, the app also listens on this computer only, for programs on this computer, for the token reports Claude Code sends if you turn its telemetry on; it keeps each report’s request id and output count in usage-telemetry.jsonl beside the usage file and discards everything else before anything is written.",
  "Claude Code’s telemetry reports carry more than token counts: your email, account ids and session id, prompt and reply lengths, which tools ran and, from Claude’s desktop app, the folders a session ran in, but not your prompt text unless you turn that on in Claude Code.",
  "Whenever Flowgauge is not listening (it is closed, its usage file is not started, Delete usage data is waiting for you to press Regenerate, Recording is paused, or another program took port 14318 first), whatever program holds port 14318 receives those reports instead.",
  "No account is required, and nothing is stored outside your own device.",
]);
const NATIVE_HOSTING_SENTENCES = Object.freeze([
  "Flowgauge is an installed application, so there is no web host in the path.",
  "Your board data goes directly between your machine and the service you connected to, Atlassian or GitHub; the “Connect with Jira” sign-in step and renewal at startup and while the app stays open pass through a Flowgauge relay, which exchanges your sign-in code or renewal token for an access token and a new renewal token and never receives board data.",
  "Renewal happens shortly before Atlassian’s reported expiry, after a refused Jira call, or when the app checks a saved sign-in again while a saved copy is shown.",
  "Your Jira sign-in is saved in this machine’s secure credential store when available: the Jira site, email address and API token for a manual connection, or the Jira site and a renewal token for “Connect with Jira”.",
  "“Connect with Jira” asks Atlassian for read-only access plus offline access, which lets the app renew that access while it stays open and after you close it.",
  "Disconnect removes the saved sign-in from this machine only: the permission you gave at Atlassian stays until you revoke Flowgauge on your Atlassian account’s connected apps page.",
  "When restoring a saved connection, the app automatically checks your Jira account and loads field and project information when the app starts, and may re-fetch the board you loaded last when the app starts or the webview reloads.",
  "If you connect to GitHub, you sign in on GitHub’s own site with a code the app shows you, then the app reads the Project you name straight from GitHub; your GitHub sign-in is saved in this machine’s secure credential store when available, and the app renews its eight-hour read-only access directly with GitHub, and no Flowgauge server is involved.",
  "A saved GitHub sign-in is checked and renewed with GitHub automatically when the app starts, with no action from you: the app sends the saved renewal credential to github.com and checks your account with GitHub’s API.",
  "A GitHub read or check can also renew it in the background when 30 minutes or less of its access remain.",
  "These requests go only to the GitHub sign-in and API addresses the GitHub features already use.",
  "If storage fails, the GitHub connection lasts only for this run and the GitHub connect panel shows a warning.",
  "Disconnect removes the saved GitHub sign-in from this machine only: the permission stays until you revoke Flowgauge in GitHub Settings → Applications → Authorized GitHub Apps.",
  "If Disconnect cannot confirm the saved GitHub sign-in is gone, an empty file named github-restore-blocked stays in the app’s data folder so the saved sign-in is not restored, and the app tries to remove it again at each start.",
  "If the app cannot write that file either, the GitHub connect panel says so and offers Retry, and until a retry succeeds the saved sign-in can be restored at the next start.",
  "That file holds no account or token.",
  "You can choose one or more granted repositories instead of naming a Project.",
  "Choose repository lists the installations and repositories granted to your sign-in.",
  "A repository load reads every issue filed in each selected repository, including issues outside any Project, directly between your machine and GitHub.",
  "Repository reads also read linked pull request bodies transiently for the fixed Review line, pull request metadata and references, and continuous integration evidence.",
  "Bodies may contain personal content; Rust reduces them to typed evidence and never saves them or passes them to page JavaScript.",
  "Repository loads save each merged pull request’s final CI verdict, with its identifier and merge time and your login, on this device and reuse it on later loads; Disconnect tries to delete it and says so if it cannot.",
  "They have no automatic CI retry; reload the repository after the reported budget reset.",
  "Before a combined read, the app checks GitHub’s fixed rate-status endpoint.",
  "Choose up to 100 repositories.",
  "Combined reads stop after 100 GitHub requests and keep 50 requests or points in reserve.",
  "All selected issue inventories are read before additional pull request checks.",
  "Remaining requests are used for those checks; any limits are named for each affected repository.",
  "An incomplete issue inventory never replaces your current dataset.",
  "An issue inventory that fails, is capped or is incomplete is named and the previous dataset is kept.",
  "The merged pull request inventory reads only identities, merge dates, repository identities and current closing issue references, newest-created first, up to ten pages of 100.",
  "Only the coverage and count of pull requests without a visible closing issue are retained from this inventory and can be included in a local Snapshot.",
  "This inventory read never requests pull request bodies.",
  "After the issues load, the app makes a separate pull request review read of up to 300 more GitHub requests, keeping the same reserve: it checks GitHub’s remaining hourly allowance, confirms each selected repository is still one the app may read, and reads, for each selected repository, the newest 200 pull requests with their identities, numbers, states, created, merged and closed dates, draft history, and each submitted review’s state and time.",
  "That read also receives who opened and who reviewed each pull request; Rust compares those account names only to leave out bot reviews and an author’s own reviews, and never saves them or passes them to page JavaScript.",
  "A repository Snapshot also stores, for each of those pull requests, its identity, number, state and dates, when it became ready for review, when it first received a review, whether it went back to draft before that review, how many times it was sent back for changes or why that could not be counted, and, when it could not be timed, why, such as an author account that could not be identified; and, for each repository, when its reviews were read, whether that read stopped at 200 pull requests and the oldest date it reached, or why its reviews could not be read and when to try again.",
  "That read then reads, for each selected repository, the newest 300 deployments with their commit, environment and creation time, the statuses of its production deployments, the newest 300 closed pull requests with their numbers, dates and merge commits, and the commit times of up to 100 deployed pull requests, at most 250 commits each.",
  "Those answers also carry the accounts GitHub attaches to them, such as who created each deployment, each closed pull request’s author, assignees, requested reviewers and who turned on auto-merge, and who wrote and committed each commit, and free text such as deployment descriptions and payloads, pull request titles, bodies, labels and branch names, and commit messages; Rust keeps only the numbers, identifiers, environment names, production flags and times it needs and drops the rest as it arrives.",
  "A repository Snapshot also stores, for each merged pull request read, its number, merge date, whether and when a production deployment shipped it and its commits' times, never a commit identifier, message, environment name or person; for each production deployment read, when it first succeeded and whether it had more statuses than were read; and, for each repository, how many deployments and pull requests were read and whether those reads stopped, or why deployments could not be read and when to try again.",
  "A Project load makes the same review read and deployment read, once its merged pull requests are read, for each repository that holds one of its issues or pull requests, under the same limits and with the same handling of accounts and free text; GitHub names those repositories in the Project read, so the check of selected repositories does not apply.",
  "Those reads cover the pull requests and deployments of those repositories whether or not they relate to the Project, and a Project Snapshot also stores each of those repositories’ identity and name and the same review and deployment evidence a repository Snapshot stores.",
  "Apart from the saved CI verdicts and the saved copies of loaded Projects and repositories described here, these repository reads stay in memory unless you choose to save a local Snapshot.",
  "A repository Snapshot stores the issue inputs, each repository’s identity and installation, source coverage, typed quality evidence and named quality limits on this device.",
  "Reopening it reads only the saved Snapshot and makes no network read.",
  "GitHub credentials are never included in a Snapshot.",
  "Usage also offers an explicit Refresh pull requests action: it reads repository metadata, retaining identity and default branch, and pull request identities, titles, states, dates and head repository and branch names, and saves that list on this device so a later load can ask GitHub only for what changed while that list can be brought up to date; Disconnect tries to delete it and says so if it cannot.",
  "Local usage is never uploaded.",
  "A coach conversation you start on the Coach tab sends the coach’s findings as it words them, including any label, status, issue type or cause name a finding mentions, its explanation cards and guides, your questions, and the figures it computes for you, which can name individual items (at most 20 per list in a result), to the provider or local server you chose, under your own key if it needs one; never a raw export row.",
]);

test('desktop privacy discloses saved Jira sign-ins and offline access', async ({ page, browser }) => {
  await stubDesktopRuntime(page);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('#liveConnectToken').fill('synthetic-private-token');
  await page.locator('button#privacyLink').click();
  const modal = page.locator('#privacyModal');
  await expect(modal).toBeVisible();
  const savedCustody = 'Your Jira sign-in is saved in this machine’s secure credential store when available: the Jira site, email address and API token for a manual connection, or the Jira site and a renewal token for “Connect with Jira”.';
  const offlineAccess = '“Connect with Jira” asks Atlassian for read-only access plus offline access, which lets the app renew that access while it stays open and after you close it.';
  const disconnectScope = 'Disconnect removes the saved sign-in from this machine only';
  const savedCopy = 'After each successful load of a Jira board, GitHub Project or GitHub repository, the desktop app keeps a copy of the loaded data on this device, one for each board, Project or set of repositories you load, replacing only the earlier copy of that same one, so it can show that data, marked as offline with the time it was loaded, when Jira or GitHub cannot be reached, including after the app starts again with no connection or with no sign-in for that source. Each copy records the account it was loaded under: your GitHub login, or the Jira site with your Atlassian account name and account ID. To load it again it keeps only IDs, keys and names: for a Jira board the same details the app remembers for your last board, for a GitHub Project its address and the names of the repositories it covers, and for GitHub repositories their installation and repository IDs and names. It holds no sign-in or token and never leaves this device. Delete saved copy deletes one copy without a connection. Disconnect for a source deletes its saved copies. Signing in to a different account removes that source’s copies saved under other accounts.';
  const reloadCopy = 'A GitHub Project or repository you loaded last may also be read again from GitHub when the app starts or the webview reloads.';
  const projectCopyAccountId = 'A GitHub Project copy also stores your GitHub account ID on this device when GitHub supplies it.';
  const rememberedCopy = 'The app remembers on this device the last Jira board, GitHub Project and GitHub repositories you loaded, as IDs, keys and names only, never a sign-in or token.';
  const forgetCopy = 'Disconnect for that source forgets them; an expired or revoked sign-in, or a sign-in to another account, keeps them.';
  const repositoryRetention = 'the saved copies of loaded Projects and repositories';
  await expect(page.locator('#privacyIntro')).toContainText(savedCustody);
  await expect(page.locator('#privacyIntro')).toContainText('restored after an app restart');
  await expect(page.locator('#privacyIntro')).toContainText('automatically checks your Jira account and loads field and project information when the app starts');
  await expect(page.locator('#privacyIntro')).toContainText('may re-fetch the board you loaded last when the app starts or the webview reloads');
  await expect(page.locator('#privacyIntro')).toContainText('If storage fails, the connection lasts only for this run');
  await expect(page.locator('#privacyIntro')).toContainText('the app shows a warning on the Jira connect panel and in a small card over a connected Jira board, but not over a board whose sign-in Jira rejected or over a GitHub, file or Snapshot dashboard.');
  await expect(page.locator('#privacyIntro')).toContainText('in which case the Jira connect panel shows a retry control.');
  await expect(page.locator('#privacyIntro')).toContainText('Disconnect clears the active connection immediately');
  await expect(page.locator('#privacyIntro')).toContainText('deletion from the secure store may still be pending');
  await expect(page.locator('#privacyIntro')).toContainText(offlineAccess);
  await expect(page.locator('#privacyIntro')).toContainText(disconnectScope);
  await expect(page.locator('#privacyIntro')).toContainText('connected apps page');
  await expect(page.locator('#privacyIntro')).toContainText(savedCopy);
  await expect(page.locator('#privacyIntro')).toContainText(reloadCopy);
  await expect(modal).toContainText(repositoryRetention);
  await expect(page.locator('#privacyHostingNote')).toContainText(savedCustody);
  await expect(page.locator('#privacyHostingNote')).toContainText(savedCopy);
  await expect(page.locator('#privacyHostingNote')).toContainText(reloadCopy);
  for (const surface of ['#privacyIntro', '#privacyHostingNote']) {
    await expect.soft(page.locator(surface)).toContainText(STARTUP_PROJECT_COPY);
    await expect.soft(page.locator(surface)).toContainText(projectCopyAccountId);
    await expect(page.locator(surface)).toContainText(rememberedCopy);
    await expect(page.locator(surface)).toContainText(forgetCopy);
  }
  await expect(page.locator('#privacyHostingNote')).toContainText(offlineAccess);
  await expect(page.locator('#privacyHostingNote')).toContainText(disconnectScope);
  await expect(page.locator('#privacyHostingNote')).toContainText('connected apps page');
  await expect(page.locator('#privacyHostingNote')).toContainText('automatically checks your Jira account and loads field and project information when the app starts');
  await expect(page.locator('#privacyHostingNote')).toContainText('may re-fetch the board you loaded last when the app starts or the webview reloads');
  const bundledLibraries = modal.locator('li').filter({ hasText: 'four open-source charting and parsing libraries' });
  await expect(bundledLibraries).toContainText('A locally opened file makes zero network requests beyond the page itself. The hosted web demo also fetches its bundled sample board and sample AI usage from the same site.');
  const analytics = modal.locator('li').filter({ hasText: 'The desktop app contains no usage analytics' });
  await expect(analytics).toContainText('A saved Jira connection can also check your account and load Jira field and project information automatically when the app starts');
  await expect(analytics).toContainText('When the app starts or the webview reloads, the app may re-fetch the Jira board, GitHub Project or GitHub repository you loaded last.');
  await expect(analytics).not.toContainText('the coach conversation you start yourself');
  await expect(modal).not.toContainText('until you disconnect');
  await expect(modal).not.toContainText('synthetic-private-token');

  const manuals = ['PRIVACY.md', 'ARCHITECTURE.md', 'desktop-shell.md'].map((name) =>
    fs.readFileSync(path.resolve(__dirname, '..', 'docs', name), 'utf8').replace(/\s+/g, ' ')
  );
  for (const manual of manuals) {
    expect(manual).toContain('secure credential store');
    expect(manual).toContain('zero-byte');
    expect(manual).toContain('OAuth');
    expect(manual).toContain('offline_access');
    expect(manual).toContain('Retry clearing saved sign-in');
    expect(manual).toContain('Disconnect and retry clearing saved sign-in');
    expect(manual).not.toContain('Retry forgetting');
  }
  expect(manuals[0]).toContain('Sign-in storage failure = run-only with warning');
  expect(manuals[0]).toContain('local removal never revokes upstream');
  expect(manuals[0]).toContain('One local copy per Jira board, GitHub Project, or repo set (replacing only that same one) shows offline with load time when unreachable, including on restart offline or unsigned-in.');
  expect(manuals[0]).toContain('Launch or webview reload may re-fetch your last Jira board, GitHub Project (showing its saved copy while re-fetching after matching account ID), or GitHub repos.');
  expect(manuals[0]).toContain('Project copies also store your GitHub account ID when supplied, matching across login changes');
  expect(manuals[0]).toContain('**Delete saved copy** works offline; **Disconnect** deletes a source\'s copies; another-account sign-in removes other accounts\' copies.');
  expect(manuals[0]).toContain('Offline copy & Snapshot');
  expect(manuals[0]).toContain('manage-profile/apps');
  expect(manuals[0]).toContain('Fresh load makes zero network requests beyond the page, except that the hosted demo also fetches its bundled sample board and sample AI usage from the same site');
  expect(manuals[0]).toContain('Restoring either sign-in checks your Jira account at startup, loads fields/projects on success, and may re-fetch your last board');
  expect(manuals[0]).toContain('Jira site, project key, board ID/name/column layout, plus listed boards\'/projects\' IDs, keys, names, and board types; GitHub Project address; GitHub installation/repo IDs and names.');
  expect(manuals[0]).toContain('**Disconnect** forgets that source; expired, revoked, or other-account sign-ins keep them (use **Disconnect** on shared machines).');
  expect(manuals[0]).not.toContain('the coach conversation you start yourself');
  expect(manuals[0]).toContain('unverified deletion keeps warning/retry on Jira connect panel: close dashboard, choose **Jira** under **Connect a source**');
  expect(manuals[0]).toContain('Warnings show on the Jira connect panel and a dismissible card over a connected Jira board — never over a rejected Jira board, or a GitHub, file, or Snapshot dashboard.');
  expect(manuals[2]).toContain('A small card over a connected Jira board shows the same warning; a board whose sign-in Jira rejected, or a GitHub, file or Snapshot dashboard, shows none.');
  expect(manuals[0]).toContain('**Forget saved sign-in**');
  expect(manuals[0]).toContain('Forbidden (`403`) on either type stays saved and retries each start until accepted or **Forget saved sign-in**.');
  expect(manuals[0]).toContain('**Forget before revoking** at Atlassian: local removal never revokes upstream, and revoking without forgetting leaves the saved sign-in retrying each start until replaced or disconnected after a successful sign-in.');
  expect(manuals[0]).not.toContain('its notice offers no way to remove it');
  expect(manuals[0]).toContain('manage-profile/security/api-tokens');
  expect(manuals[0]).not.toContain('Either way, your credential');
  expect(manuals[2]).not.toContain('restart persistence requires a stable signed identity');

  const web = await browser.newPage();
  try {
    await web.goto(INDEX_HTML, { waitUntil: 'load' });
    await web.locator('button#privacyLink').click();
    await expect(web.locator('#privacyIntro')).toContainText('runs entirely in your browser');
    await expect(web.locator('#privacyModal')).toContainText('zero network requests');
    await expect(web.locator('#privacyModal')).toContainText('A locally opened file makes zero network requests beyond the page itself. The hosted web demo also fetches its bundled sample board and sample AI usage from the same site.');
    await expect(web.locator('#privacyModal')).toContainText('The hosted web demo takes no CSV of your own.');
    await expect(web.locator('#privacyIntro')).not.toContainText('automatically checks your Jira account');
    await expect(web.locator('#privacyModal')).not.toContainText(savedCustody);
  } finally {
    await web.close();
  }
});

test('repository reads are disclosed in desktop privacy copy and the privacy manual', async ({ page }) => {
  await stubDesktopRuntime(page);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('button#privacyLink').click();
  await expect(page.locator('#privacyModal')).toBeVisible();
  const intro = page.locator('#privacyIntro');
  const hosting = page.locator('#privacyHostingNote');
  for (const surface of [intro, hosting]) {
    await expect(surface).toContainText('You can choose one or more granted repositories instead of naming a Project.');
    await expect(surface).toContainText('Choose repository lists the installations and repositories granted to your sign-in');
    await expect(surface).toContainText('A repository load reads every issue filed in each selected repository, including issues outside any Project');
    await expect(surface).toContainText('your GitHub sign-in is saved in this machine’s secure credential store when available, and the app renews its eight-hour read-only access directly with GitHub');
    await expect(surface).not.toContainText('the read-only token stays in the app’s memory until you quit or it expires after eight hours');
    await expect(surface).toContainText('no Flowgauge server is involved');
    await expect(surface).toContainText('reads the Project you name straight from GitHub');
  }
  const inventoryFields = 'installation identities, repository identities and names, private and archived flags, and whether issues are enabled';
  const issueFields = 'identity, title, current state and close reason, created, updated and closed dates, current labels, native issue type and sub-issue count';
  const retention = 'Apart from the saved CI verdicts and the saved copies of loaded Projects and repositories described here, these repository reads stay in memory unless you choose to save a local Snapshot. A repository Snapshot stores the issue inputs, each repository’s identity and installation, source coverage, typed quality evidence and named quality limits on this device. Reopening it reads only the saved Snapshot and makes no network read. GitHub credentials are never included in a Snapshot.';
  const budget = 'Choose up to 100 repositories. Combined reads stop after 100 GitHub requests and keep 50 requests or points in reserve. All selected issue inventories are read before additional pull request checks. Remaining requests are used for those checks; any limits are named for each affected repository. An incomplete issue inventory never replaces your current dataset.';
  const complete = 'An issue inventory that fails, is capped or is incomplete is named and the previous dataset is kept.';
  const preflight = 'Before a combined read, the app checks GitHub’s fixed rate-status endpoint.';
  const limits = 'A repository read includes no Project placement, stage history or label history.';
  const evidence = 'Repository reads also read linked pull request bodies transiently for the fixed Review line, pull request metadata and references, and continuous integration evidence.';
  const retry = 'Repository loads save each merged pull request’s final CI verdict, with its identifier and merge time and your login, on this device and reuse it on later loads; Disconnect tries to delete it and says so if it cannot. They have no automatic CI retry; reload the repository after the reported budget reset.';
  const merged = 'The merged pull request inventory reads only identities, merge dates, repository identities and current closing issue references, newest-created first, up to ten pages of 100.';
  const summary = 'Only the coverage and count of pull requests without a visible closing issue are retained from this inventory and can be included in a local Snapshot. This inventory read never requests pull request bodies.';
  const reviewRead = 'After the issues load, the app makes a separate pull request review read of up to 300 more GitHub requests, keeping the same reserve: it checks GitHub’s remaining hourly allowance, confirms each selected repository is still one the app may read, and reads, for each selected repository, the newest 200 pull requests with their identities, numbers, states, created, merged and closed dates, draft history, and each submitted review’s state and time.';
  const reviewPeople = 'That read also receives who opened and who reviewed each pull request; Rust compares those account names only to leave out bot reviews and an author’s own reviews, and never saves them or passes them to page JavaScript.';
  const reviewSnapshot = 'A repository Snapshot also stores, for each of those pull requests, its identity, number, state and dates, when it became ready for review, when it first received a review, whether it went back to draft before that review, how many times it was sent back for changes or why that could not be counted, and, when it could not be timed, why, such as an author account that could not be identified; and, for each repository, when its reviews were read, whether that read stopped at 200 pull requests and the oldest date it reached, or why its reviews could not be read and when to try again.';
  const deploymentRead = 'That read then reads, for each selected repository, the newest 300 deployments with their commit, environment and creation time, the statuses of its production deployments, the newest 300 closed pull requests with their numbers, dates and merge commits, and the commit times of up to 100 deployed pull requests, at most 250 commits each.';
  const deploymentPeople = 'Those answers also carry the accounts GitHub attaches to them, such as who created each deployment, each closed pull request’s author, assignees, requested reviewers and who turned on auto-merge, and who wrote and committed each commit, and free text such as deployment descriptions and payloads, pull request titles, bodies, labels and branch names, and commit messages; Rust keeps only the numbers, identifiers, environment names, production flags and times it needs and drops the rest as it arrives.';
  const deploymentSnapshot = 'A repository Snapshot also stores, for each merged pull request read, its number, merge date, whether and when a production deployment shipped it and its commits\' times, never a commit identifier, message, environment name or person; for each production deployment read, when it first succeeded and whether it had more statuses than were read; and, for each repository, how many deployments and pull requests were read and whether those reads stopped, or why deployments could not be read and when to try again.';
  const projectRead = 'A Project load makes the same review read and deployment read, once its merged pull requests are read, for each repository that holds one of its issues or pull requests, under the same limits and with the same handling of accounts and free text; GitHub names those repositories in the Project read, so the check of selected repositories does not apply.';
  const projectSnapshot = 'Those reads cover the pull requests and deployments of those repositories whether or not they relate to the Project, and a Project Snapshot also stores each of those repositories’ identity and name and the same review and deployment evidence a repository Snapshot stores.';
  const bodies = 'Bodies may contain personal content; Rust reduces them to typed evidence and never saves them or passes them to page JavaScript.';
  for (const promise of [inventoryFields, issueFields, retention, limits, evidence, retry, merged, summary, bodies, budget, complete, preflight, reviewRead, reviewPeople, reviewSnapshot, deploymentRead, deploymentPeople, deploymentSnapshot, projectRead, projectSnapshot]) await expect(intro).toContainText(figure(promise));
  await hosting.scrollIntoViewIfNeeded();
  await expect(hosting).toBeVisible();
  await expect(hosting).toContainText('directly between your machine and GitHub');
  await expect(hosting).not.toContainText(issueFields);

  const privacy = fs.readFileSync(path.resolve(__dirname, '..', 'docs', 'PRIVACY.md'), 'utf8').replace(/\s+/g, ' ');
  expect(privacy).toContain('Leaving the Usage tab clears its in-memory usage data and keeps your filter choices and the pull request list GitHub confirmed for the chosen repository, until you pick another repository, another board loads, you return to the start screen, the GitHub sign-in changes or the app quits; cost math stays local.');
  for (const promise of [retention, merged, summary, bodies, budget, complete, preflight, reviewRead, reviewPeople, reviewSnapshot, deploymentRead, deploymentPeople, deploymentSnapshot, projectRead, projectSnapshot]) {
    await expect(hosting).toContainText(figure(promise));
  }
  await expect(hosting).toContainText(evidence);
  await expect(hosting).toContainText(retry);
  for (const fact of [
    'Choose repository',
    'installation IDs, repo IDs/names, private/archived, Issues enabled',
    '≤100 repos; checks rate-status endpoint; stops at 100 requests (50 reserve); all issues incl. outside Projects: ID, title, state, close reason, created/updated/closed dates, labels, issue type, sub-issue count',
    'Project placement, stage/label history',
    'failed/capped/incomplete keeps previous dataset',
    'Newest-created first, ≤10×100 pages: IDs, merge dates, repo IDs, closing issue refs',
    'Coverage & count of PRs without visible closing issue',
    'Closing PR bodies (`Review:` line)',
    'Bodies/titles (may hold personal content) reduced in Rust; never saved, shown, or passed to JS',
    'Separate pass ≤300 requests (50 reserve); checks hourly allowance (& repo access on repo loads); newest 200 PRs/repo',
    'Author/reviewer logins (compared in Rust only to drop bots & self-reviews)',
    'Newest 300 deployments/repo (commit, env, time), prod statuses, newest 300 closed PRs (numbers, dates, merge commits), commit times of ≤100 deployed PRs (≤250 commits each)',
    'no commit ID/env/person in Snapshots',
    'Project loads run review/deployment reads across all PRs/deployments of every repo holding a Project issue or PR (even unrelated); Project Snapshots also store those repos\' IDs/names plus that evidence.',
    'Repo loads read all issue inventories before PR checks (limits named per repo).',
    'Flowgauge never keeps who moved/added/removed a card or authored, merged, reviewed, ran checks on, or posted a status on a PR.',
    'non-Project/removed issues',
    'no Flowgauge server',
    'Renewal credential in OS `secure credential store`; 8-hour access token in memory',
    'GitHub Settings → Applications → Authorized GitHub Apps',
    '**repo** loads have no auto-retry',
    'Reopening a Snapshot makes no network read',
  ]) {
    expect(privacy).toContain(fact);
  }
  for (const obsolete of ['This repository read stays in memory for this session.', 'cannot be saved as a Snapshot',
    'Only the coverage and count of pull requests without a visible closing issue stay in memory for this session.',
    'GitHub credentials remain session-only']) {
    await expect(intro).not.toContainText(obsolete);
    await expect(hosting).not.toContainText(obsolete);
    expect(privacy).not.toContain(obsolete);
  }
});

// The saved-copy sync keeps contacting Jira and GitHub by itself, so every place that tells the reader about
// the start-up and webview-reload re-fetch also tells them about it. The sentence is the fixed disclosure.
const AUTOMATIC_RECONTACT = 'While a saved copy is shown because Jira or GitHub could not be reached, the app also keeps trying by itself, first a few seconds after the copy appears and then less often, settling at about once every two to two and a half minutes, and starting over from a few seconds whenever this computer reconnects, you press Try again or you pick that board in Boards, to check that source\u2019s saved sign-in and load that board, Project or repository fresh from the same addresses, and stops once it loads, the service refuses, or the copy leaves the screen.';
const countOf = (text: string, part: string) => text.split(part).length - 1;

test('the automatic re-contact of a saved copy is disclosed wherever the start-up re-fetch is, in the app and in the privacy manual', async ({ page }) => {
  await stubDesktopRuntime(page);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('button#privacyLink').click();
  await expect(page.locator('#privacyModal')).toBeVisible();
  const collapse = (text: string | null) => (text ?? '').replace(/\s+/g, ' ');

  for (const [name, surface] of [['privacy intro', page.locator('#privacyIntro')], ['hosting note', page.locator('#privacyHostingNote')],
    ['privacy modal', page.locator('#privacyModal')]] as const) {
    const text = collapse(await surface.textContent());
    const reloads = countOf(text.replaceAll(STARTUP_PROJECT_COPY, ''), 'webview reloads');
    expect(reloads, `${name} says where the app re-fetches`).toBeGreaterThan(0);
    expect(countOf(text, AUTOMATIC_RECONTACT), `${name} discloses the automatic re-contact once for each re-fetch it states`).toBe(reloads);
  }

  const privacyRaw = fs.readFileSync(path.resolve(__dirname, '..', 'docs', 'PRIVACY.md'), 'utf8');
  const places = privacyRaw.split(/\n\s*\n|\n\s*(?=[-*] )/).map(collapse).filter(place => place.includes('webview reload'));
  expect(places.length, 'the deduplicated privacy manual states the re-fetch once in Shared desktop behaviours').toBe(1);
  expect(places[0]).toContain('While an offline copy shows, Flowgauge retries checking saved sign-in and reloading from the same addresses: starting after a few seconds, backing off to ~2–2.5 min, resetting on reconnect, **Try again**, or picking that board in **Boards**, and stopping on load, refusal, or leaving the screen.');
  expect(countOf(privacyRaw, '#shared-desktop-behaviours'), 'both Jira and GitHub sections link to Shared desktop behaviours').toBeGreaterThanOrEqual(2);
});

test('the Connect with Jira relay disclosure names the retry of a saved sign-in', async ({ page }) => {
  await stubDesktopRuntime(page);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('button#privacyLink').click();
  await expect(page.locator('#privacyModal')).toBeVisible();
  const collapse = (text: string | null) => (text ?? '').replace(/\s+/g, ' ');
  const manual = collapse(fs.readFileSync(path.resolve(__dirname, '..', 'docs', 'PRIVACY.md'), 'utf8'));

  expect(manual).toContain('OAuth renews via the relay at startup, pre-expiry from response arrival (even idle), once on a refused expired call, and on saved-copy auto-retry checks.');

  const renewal = 'Renewal happens shortly before Atlassian\u2019s reported expiry, after a refused Jira call, or when the app checks a saved sign-in again while a saved copy is shown.';
  await expect(page.locator('#privacyHostingNote')).toContainText(renewal);
  await expect(page.locator('#privacyHostingDetail')).toContainText(renewal);
  await expect(page.locator('#privacyModal li').filter({ hasText: 'This runs only on the hosted web app' })).toContainText(renewal);
});

test.describe('Desktop privacy copy is machine-accurate (not "in your browser")', () => {
  test('desktop: empty-state + modal claims say "on your machine", never "browser"', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });

    await expect(page.locator('#appearancePanel .snapshot-panel-header p'))
      .toHaveText('Display preferences for this app. They apply to every dataset and persist between visits.');
    await expect(page.locator('#stageEditorModal .override-intro'))
      .toContainText('edits are saved in this app and apply immediately.');

    const startIntro = page.locator('.empty-state-intro');
    await expect(startIntro).toContainText('runs on your machine');
    // Pin the SCOPED term. "your Jira data never touches our servers" was too broad on desktop: the
    // sign-in relay does receive the authorization code and the access token, which are Jira
    // credentials. Only board data is genuinely never touched, and this surface had no coverage at
    // all.
    await expect(startIntro).toContainText('board data never touches our servers');
    await expect(startIntro).not.toContainText('Jira data never touches our servers');
    await expect(startIntro).not.toContainText('in your browser');
    await expect(startIntro).not.toContainText('web demo');
    await expect(startIntro.getByRole('link')).toHaveCount(0);

    const intro = page.locator('#privacyIntro');
    await expect(intro).toContainText('native app on your machine');
    await expect(intro).toContainText('board data travels straight between your machine and the service you connected to, Atlassian or GitHub');
    await expect(intro).not.toContainText('runs entirely in your browser');

    const hosting = page.locator('#privacyHostingNote');
    await expect(hosting).toContainText('installed application');
    await expect(hosting).not.toContainText('static hosting provider');

    // Now OPEN the modal — the moment a user actually reads these claims — and
    // re-assert. The init-time swap must survive whatever the open path does
    // (today it only toggles classes; if it ever rebuilds the modal body, the
    // web copy would silently return and this goes red).
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    await expect(intro).toContainText('native app on your machine');
    await expect(intro).not.toContainText('runs entirely in your browser');
  });

  // THE FALSE-CLAIM ANTI-REGRESSION. Three surfaces shipped a claim that
  // the desktop app's live Jira connection goes SOLELY between the user's machine and Atlassian.
  // That is false: "Connect with Jira" posts its one-time authorization code to the Flowgauge OAuth
  // relay (workers/oauth-relay.js), because Atlassian 3LO is a confidential client whose
  // client_secret cannot ship in a downloadable binary. The claim is true of board DATA only, which
  // the relay never receives.
  //
  // WHICH HALF CARRIES THE INVARIANT: the POSITIVE assertions do. Requiring the relay disclosure on
  // both desktop-swapped surfaces means any rewrite that drops it fails, whatever wording replaces it.
  // The negative assertions are deliberately narrower — verbatim freezes of the three sentences that
  // actually shipped, so those exact regressions are named unmistakably in the failure output. They
  // are NOT a general falsehood detector: a fresh phrasing of the same lie ("the connection runs only
  // between your machine and Atlassian") would slip past them, and is caught only because writing it
  // means deleting the disclosure the positive assertions require. Do not read the negative list as
  // covering paraphrases.
  // Mutation-proof: restore any of the three original sentences → the matching assertion goes red.
  test('desktop: no privacy surface claims the whole connection is machine-to-Atlassian, and the sign-in relay is disclosed', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    const modal = page.locator('#privacyModal');
    await expect(modal).toBeVisible();

    for (const surface of ['#privacyIntro', '#privacyHostingNote']) {
      await expect(page.locator(surface)).toContainText('sign-in step and renewal at startup and while the app stays open pass through a Flowgauge relay');
      await expect(page.locator(surface)).toContainText('Renewal happens shortly before Atlassian’s reported expiry, after a refused Jira call, or when the app checks a saved sign-in again while a saved copy is shown.');
    }
    // The relay is disclosed on the two desktop-swapped surfaces the user actually reads.
    await expect(page.locator('#privacyIntro')).toContainText('“Connect with Jira” sign-in step');
    await expect(page.locator('#privacyIntro')).toContainText('Flowgauge relay');
    await expect(page.locator('#privacyHostingNote')).toContainText('Flowgauge relay');
    await expect(page.locator('#privacyIntro')).toContainText('which exchanges your sign-in code or renewal token for an access token and a new renewal token and never receives board data');
    await expect(page.locator('#privacyHostingNote')).toContainText('which exchanges your sign-in code or renewal token for an access token and a new renewal token and never receives board data');
    // Ordinary English spacing before the opening curly quote: a prior rewrite joined
    // "the" straight onto the quote ("the“Connect"), which reads as one run-on word.
    await expect(page.locator('#privacyIntro')).toContainText('The “Connect with Jira”');
    await expect(page.locator('#privacyHostingNote')).toContainText('the “Connect with Jira”');

    // And every unqualified form of the falsehood is gone from the modal as a whole.
    await expect(modal).not.toContainText('a live Jira connection talks only between your machine and Atlassian');
    await expect(modal).not.toContainText('goes solely between your machine and Atlassian');
    await expect(modal).not.toContainText('A live Jira connection goes directly from your machine to Atlassian');
  });

  test('web build (contrast): the analytics bullet discloses the relay too — it is not a desktop-only carve-out', async ({ page }) => {
    // The bullet lives in the shell, so it renders on BOTH builds and is NOT swapped by 25-init.
    // A fix applied only to the desktop swap would leave the web modal still claiming the desktop
    // app's traffic is solely machine↔Atlassian, which is the same falsehood in the same words.
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    const modal = page.locator('#privacyModal');
    await expect(modal).toBeVisible();
    // Pin the BULLET, not just the modal, and assert all three parts of the disclosure. Asserting
    // only "never receives board data" across the whole modal was too loose: a rewrite that dropped
    // the relay and the sign-in-code wording but kept that tail clause would still pass, leaving the
    // web build with no disclosure at all.
    const relayDisclosure = modal.locator('li').filter({ hasText: 'Flowgauge relay' });
    await expect(relayDisclosure).toHaveCount(1);
    await expect(relayDisclosure).toContainText('“Connect with Jira” sign-in step');
    await expect(relayDisclosure).toContainText('sign-in step and renewal at startup and while the app stays open pass through a Flowgauge relay, which exchanges your sign-in code or renewal token for an access token and a new renewal token and never receives board data.');
    await expect(relayDisclosure).toContainText('Renewal happens shortly before Atlassian’s reported expiry, after a refused Jira call, or when the app checks a saved sign-in again while a saved copy is shown.');
    await expect(modal).not.toContainText('goes solely between your machine and Atlassian');
  });

  // The desktop app gains a second network feature, the Coach tab's coach
  // conversation under the user's own key, whose tool results can name individual items. Every desktop privacy surface that described the live Jira connection as the
  // only traffic has to name it too, or it ships the false-claim shape again (a true-of-board-data claim
  // stated as true of everything). The POSITIVE assertions carry the invariant: drop the
  // disclosure from either swapped surface and the named row goes red. The web build keeps no AI
  // wording at all (the web has no AI feature), so the contrast row pins the wrong-direction leak.
  test('desktop: the intro and hosting note disclose the coach conversation under the user\'s own key', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    const intro = page.locator('#privacyIntro');
    await expect(intro).toContainText('coach conversation');
    await expect(intro).toContainText('under your own key');
    await expect(intro).toContainText('label, status, issue type or cause name');
    // Tool results leave too, and the intro says what they can carry. The word
    // "only" is gone from both surfaces: it was true of the briefing and false now.
    await expect(intro).toContainText('the figures it computes for you');
    await expect(intro).toContainText('item keys, titles, issue types, statuses, assignee names, project keys, labels, dates, day figures, ages and whether an item is flagged as blocked');
    await expect(intro).toContainText('never a raw export row');
    await expect(intro).toContainText('its description');
    await expect(intro).not.toContainText('sends only');
    await expect(intro).toContainText('what goes to the AI provider or local server you chose, under your own key if it needs one, is');
    await expect(intro).toContainText('its explanation cards and guides (for a Local server, only the cards for those findings and the guides it looks up)');
    await expect(intro).toContainText('none of that goes to any provider or server unless you do. Before that, only two buttons send a request: Connect checks the provider or server you chose, with your key if you gave one, and Find models asks a Local server on this computer for its model list, with no key and no board data.');
    const hosting = page.locator('#privacyHostingNote');
    await expect(hosting).toContainText('coach conversation');
    await expect(hosting).toContainText('under your own key');
    await expect(hosting).toContainText('to the provider or local server you chose, under your own key if it needs one');
    await expect(hosting).toContainText('the figures it computes for you');
    await expect(hosting).toContainText('at most 20 per list in a result');
    await expect(hosting).toContainText('never a raw export row');
    await expect(hosting).not.toContainText('sends only');
    // The shared bullet scopes the zero-request and no-Jira-data promise to web and local file loads.
    const modal = page.locator('#privacyModal');
    await expect(modal).toContainText('A locally opened file makes zero network requests beyond the page itself. The hosted web demo also fetches its bundled sample board and sample AI usage from the same site. Neither sends Jira data; once loaded, both work fully offline.');
    await expect(modal).toContainText('which can name individual items; never a raw export row');
  });

  // The desktop app gains a third network feature, the read-only GitHub sign-in by device
  // flow. Both swapped surfaces name it, where the sign-in is saved and how its access is renewed, and that no
  // Flowgauge server is in the path. The web build has no GitHub surface, so its copy stays silent.
  test('desktop: the intro and hosting note disclose the GitHub sign-in and where it is saved', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    const githubStartup = 'A saved GitHub sign-in is checked and renewed with GitHub automatically when the app starts';
    const githubMarker = 'If Disconnect cannot confirm the saved GitHub sign-in is gone, an empty file named github-restore-blocked stays in the app’s data folder so the saved sign-in is not restored, and the app tries to remove it again at each start. If the app cannot write that file either, the GitHub connect panel says so and offers Retry, and until a retry succeeds the saved sign-in can be restored at the next start.';
    for (const surface of ['#privacyIntro', '#privacyHostingNote']) {
      const el = page.locator(surface);
      await expect(el).toContainText('If you connect to GitHub, you sign in on GitHub’s own site with a code the app shows you');
      await expect(el).toContainText('your GitHub sign-in is saved in this machine’s secure credential store when available, and the app renews its eight-hour read-only access directly with GitHub');
      await expect(el).not.toContainText('the read-only token stays in the app’s memory until you quit or it expires after eight hours');
      await expect(el).toContainText('no Flowgauge server is involved');
      // The saved sign-in is used with no user action at every start; Jira's startup check was
      // already named, so GitHub gets the matching sentences, and the restore-block marker is named.
      await expect(el).toContainText(githubStartup);
      await expect(el).toContainText('the app sends the saved renewal credential to github.com and checks your account with GitHub’s API');
      await expect(el).toContainText('A GitHub read or check can also renew it in the background when 30 minutes or less of its access remain.');
      await expect(el).toContainText(githubMarker);
    }
    // The shared analytics bullet is desktop-visible too and names the GitHub startup check beside Jira's.
    const analytics = page.locator('#privacyModal li').filter({ hasText: 'The desktop app contains no usage analytics' });
    await expect(analytics).toContainText(githubStartup);
    // The modal as a whole: the storage-failure and Disconnect promises, the AI provider keys as the
    // only session-only credentials, and no sentence calling the GitHub sign-in session-only.
    const modal = page.locator('#privacyModal');
    await expect(modal).toContainText('AI provider keys remain session-only');
    await expect(modal).toContainText('If storage fails, the GitHub connection lasts only for this run and the GitHub connect panel shows a warning.');
    await expect(modal).toContainText('Disconnect removes the saved GitHub sign-in from this machine only: the permission stays until you revoke Flowgauge in GitHub Settings → Applications → Authorized GitHub Apps.');
    await expect(modal).not.toContainText('GitHub and AI provider credentials remain session-only');
    await expect(modal).not.toContainText('GitHub credentials remain session-only');
  });

  // The Usage tab reads the user's own Claude Code transcripts, Codex session logs and Antigravity conversation
  // logs from disk and writes one usage file, a fourth thing the desktop app does with the user's data. One
  // first read covers all three tools, so the intro names each in the same terms: what is read (transcripts,
  // session logs, conversation logs and the git settings of their folders), what starts the first
  // read, that a delete holds reading until Regenerate, every field the file holds beyond token counts, that nothing
  // leaves the machine, and that the Usage view reads the file locally with optional metadata reads disclosed before
  // Load, as docs/PRIVACY.md says, which names the Codex and Antigravity read sets too. Mutation: drop either
  // sentence, Codex or Antigravity from either surface, or any promise of PRIVACY.md's Local Antigravity scan row, and this goes red.
  test('desktop: the intro discloses the Usage tab reading Claude Code transcripts, Codex session logs and Antigravity conversation logs into a usage file and what it holds', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    await expect(page.locator('#privacyIntro')).toContainText('The Usage tab reads your own Claude Code transcripts, Codex session logs and Antigravity conversation logs, the folder each Antigravity conversation recorded, and the git settings of the folders they ran in, on this machine. The first read starts when you open the Usage tab with a board loaded; starting the app or loading a board before then reads nothing. After that, the app reads new logs each time it starts. Once the app records that you deleted your usage data, nothing is read again and the app does not listen for token reports until you press Regenerate, even if a file could not be deleted. If the delete is refused or cannot be recorded, nothing is deleted, and reading and listening can continue. It writes one usage file of token counts with each turn’s model, time, folder path, branch and repository, session start type when recorded, and the name you type if any, never conversation text. For Codex work item attribution, the app saves a repository-scoped issue reference, a Jira key, or Unattributed. Raw remote URLs, command text and results stay out of the usage file. Nothing is uploaded. The app saves the weekly allowance percentage reported by Codex, its observation time, and the reset time when provided.');
    await expect(page.locator('#privacyIntro')).toContainText(USAGE_PR_PRIVACY);
    const privacy = fs.readFileSync(path.resolve(__dirname, '..', 'docs', 'PRIVACY.md'), 'utf8').replace(/\s+/g, ' ');
    expect(privacy).toContain('Codex `rollout-*.jsonl`');
    expect(privacy).toContain('Antigravity `brain/<id>/.system_generated/logs/transcript.jsonl`');
    expect(privacy).toContain('read from a stored table into memory only and never written to disk, its `-wal` file unread, titles and previews never selected.');
    expect(privacy).toContain('Flowgauge never follows a link to reach an Antigravity file: a linked folder or file is skipped.');
    expect(privacy).toContain('Usage files, text, paths, local branches, and tokens never upload.');
    expect(privacy).toContain('unambiguous start type (unattributed if missing/unrecognized/ambiguous)');
    expect(privacy).toContain('Codex weekly allowance');
  });

  // The app READS a GitHub Project's content over api.github.com/graphql under the user's
  // read-only token (src-tauri/src/github.rs), so GitHub is a place the user's board data goes,
  // not only a sign-in. Both swapped surfaces have to name it in the destination clause, or they
  // ship the false-claim shape again — a claim true of one destination stated as if it were the only one.
  // The NEGATIVE here is written as the claim's SHAPE, not a verbatim sentence: any board-data
  // clause that reaches Atlassian and ends without naming the other destination trips it, whatever
  // words carry it, so a future reword cannot reintroduce the same falsehood unnoticed.
  test('desktop: the intro and hosting note name GitHub as somewhere board data goes, not Atlassian alone', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    for (const surface of ['#privacyIntro', '#privacyHostingNote']) {
      const el = page.locator(surface);
      await expect(el).toContainText(/board data[^.;]*Atlassian or GitHub/);
      await expect(el).toContainText('reads the Project you name straight from GitHub');
      await expect(el).not.toContainText(/board data[^.;]*Atlassian(?![^.;]*GitHub)/);
    }
    // The two per-element negatives above are strictly implied by this modal-wide one (each
    // element's text is a substring of the modal's), but they stay: they name the exact surface a
    // reader will look at in the failure output. The widening is what catches the passages the
    // desktop swap does NOT touch — the shared analytics bullet lives in the shell and shipped the
    // same narrowed claim three paragraphs from its correction.
    const modal = page.locator('#privacyModal');
    await expect(modal).not.toContainText(/board data[^.;]*Atlassian(?![^.;]*GitHub)/);
    // And the same SHAPE for the desktop app's traffic: any sentence claiming its network requests
    // are EXCLUSIVELY Jira's, without naming GitHub, trips it whatever words carry it. The app also
    // talks to github.com / api.github.com and to the coach provider. The exclusivity word is part
    // of the shape, not a loophole: without it the pattern also fires on the offline-load sentence
    // ("a fresh load makes zero network requests beyond the page itself, and your Jira data itself
    // is never transmitted"), which is true and must stay.
    await expect(modal).not.toContainText(
      /(?:only[^.;]*network (?:requests|traffic)|network (?:requests|traffic)[^.;]*only)[^.;]*Jira(?![^.;]*GitHub)/
    );
  });

  test('web build (contrast): no privacy surface mentions the GitHub sign-in', async ({ page }) => {
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    // The hosting note names GitHub as the static host on the web, so pin the sign-in wording.
    await expect(page.locator('#privacyIntro')).not.toContainText('GitHub');
    await expect(page.locator('#privacyHostingNote')).not.toContainText('connect to GitHub');
  });

  test('web build (contrast): no privacy surface mentions the coach conversation', async ({ page }) => {
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await expect(page.locator('#privacyIntro')).not.toContainText('coach conversation');
    await expect(page.locator('#privacyHostingNote')).not.toContainText('coach conversation');
    await expect(page.locator('#privacyIntro')).not.toContainText('AI');
  });

  test('desktop: footer note says "Data stays on your machine"', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('#fileInput').setInputFiles(CONSTANT_CSV);
    await expect(page.locator('#dashboardContent')).toBeVisible({ timeout: 10_000 });

    const note = page.locator('.footer-note');
    await expect(note).toContainText('Data stays on your machine');
    await expect(note).not.toContainText('in your browser');
  });

  test('web build (contrast): the browser wording is retained — the desktop swap must not leak to web', async ({ page }) => {
    // No __TAURI__ stub ⇒ IS_DESKTOP false ⇒ the web copy stands. Pairs with the
    // desktop assertions so a swap firing on the WEB build (the wrong-direction
    // regression) is caught too.
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await expect(page.locator('#appearancePanel .snapshot-panel-header p'))
      .toHaveText('Display preferences for this browser. They apply to every dataset and persist between visits.');
    await expect(page.locator('#stageEditorModal .override-intro'))
      .toContainText('edits are saved in this browser and apply immediately.');
    await expect(page.locator('.empty-state-intro')).toContainText('in your browser');
    await expect(page.locator('#privacyIntro')).toContainText('runs entirely in your browser');
    await expect(page.locator('#privacyHostingNote')).toContainText('static hosting provider');
  });

  // The desktop app bundles Rust crates that THIRD-PARTY-LICENSES.txt
  // (the web build's JS-library file) doesn't cover — the web sentence claiming that
  // file lists "the bundled open-source libraries" is therefore FALSE on desktop unless
  // the Rust notices are also surfaced. A real <button> (not a link) invokes the Rust
  // command, because a Tauri window has no back button and would strand the user in a
  // text file. Mutation-proof: revert the 25-init swap → (a) goes red (no button, or
  // invoke never called); make the button unconditional (drop the IS_DESKTOP gate) →
  // (b) goes red (button present on web).
  test('desktop: Privacy modal exposes the Rust notices button, wired to open_third_party_notices', async ({ page }) => {
    await stubDesktopRuntime(page);
    // Layer a call-recording wrapper on TOP of the stub's no-op invoke (added after,
    // so it runs after — addInitScripts fire in registration order — and wraps the
    // real stub rather than replacing it).
    await page.addInitScript(() => {
      const w = window as unknown as {
        __TAURI__: { core: { invoke: (cmd: string, ...a: unknown[]) => unknown } };
        __invokeCalls: string[];
      };
      w.__invokeCalls = [];
      const orig = w.__TAURI__.core.invoke;
      w.__TAURI__.core.invoke = (cmd: string, ...args: unknown[]) => {
        w.__invokeCalls.push(cmd);
        return orig(cmd, ...args);
      };
    });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });

    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();

    const btn = page.locator('#rustNoticesLink');
    await expect(btn).toBeVisible();
    await btn.click();

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __invokeCalls: string[] }).__invokeCalls))
      .toContain('open_third_party_notices');
  });

  test('web build (contrast): #rustNoticesLink is absent from the DOM entirely — the web build ships no Rust', async ({ page }) => {
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    await expect(page.locator('#rustNoticesLink')).toHaveCount(0);
  });

  // When open_third_party_notices REJECTS, the click
  // must not silently do nothing — the user gets told where the file actually
  // is. Mutation-proof: revert the handler to swallow-into-console.warn only
  // (no DOM change on failure) and this goes red, since the fallback text never
  // appears.
  test('desktop: a rejected open_third_party_notices tells the user, not just the console', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.addInitScript(() => {
      const w = window as unknown as { __TAURI__: { core: { invoke: (cmd: string, ...a: unknown[]) => unknown } } };
      w.__TAURI__.core.invoke = (cmd: string) =>
        cmd === 'open_third_party_notices'
          ? Promise.reject({ kind: 'not-found' })
          : Promise.resolve();
    });
    await page.goto(INDEX_HTML, { waitUntil: 'load' });

    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();

    const btn = page.locator('#rustNoticesLink');
    await btn.click();

    // The button is REPLACED by the fallback, never left as a dead control: a
    // silent swallow leaves it in place, so this count is what goes red then.
    await expect(btn).toHaveCount(0);
    // "application bundle" appears ONLY in the fallback — the surrounding sentence
    // already names THIRD-PARTY-RUST-LICENSES.txt regardless of failure, so asserting
    // the filename here would pass even with no fallback at all.
    await expect(page.locator('#privacyThirdParty')).toContainText('application bundle');
  });

  // The local usage promise and the opt-in metadata read coexist with the telemetry disclosure.
  test('desktop: Usage discloses optional GitHub metadata reads and the telemetry listener', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    await page.locator('button#privacyLink').click();
    await expect(page.locator('#privacyModal')).toBeVisible();
    const intro = page.locator('#privacyIntro');
    await expect(intro).toContainText(USAGE_PR_PRIVACY);
    await expect(intro).toContainText('Disconnect from GitHub also tries to delete the saved CI verdicts and pull request list, and says so if it cannot.');
    await expect(page.locator('#privacyHostingNote')).toContainText('Usage also offers an explicit Refresh pull requests action');
    await expect(page.locator('#privacyHostingNote')).toContainText('and saves that list on this device so a later load can ask GitHub only for what changed while that list can be brought up to date; Disconnect tries to delete it and says so if it cannot.');
    await expect(intro).toContainText('listens on this computer only');
    await expect(intro).toContainText('usage-telemetry.jsonl');
    await expect(intro).toContainText('account ids and session id');
    await expect(intro).toContainText('the folders a session ran in');
    await expect(intro).toContainText('not your prompt text');
    await expect(intro).toContainText('its usage file is not started');
    await expect(intro).toContainText('Recording is paused');
  });

  test('the Privacy modal names the GitHub label mapping kept on the device, as docs/PRIVACY.md does', async ({ page }) => {
    await stubDesktopRuntime(page);
    await page.goto(INDEX_HTML, { waitUntil: 'load' });
    const clearingParagraph = page
      .locator('h2', { hasText: 'Clearing your data' })
      .locator('xpath=following-sibling::p[1]');
    await expect(clearingParagraph).toContainText(
      'that choice is kept per Project in localStorage too (and inside any Snapshot you save), and is removed when you clear site data.'
    );

    const privacy = fs.readFileSync(path.resolve(__dirname, '..', 'docs', 'PRIVACY.md'), 'utf8').replace(/\s+/g, ' ');
    expect(privacy).toContain(
      'that choice is kept per Project in `localStorage` too (and inside any Snapshot you save), and is removed when you clear site data.'
    );
  });
});


test('continuation privacy explains local history retention and frozen Snapshots', async ({ page }) => {
  await stubDesktopRuntime(page);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('button#privacyLink').click();
  const modal = page.locator('#privacyModal');
  await expect(modal).toBeVisible();
  const promises = [
    'When you confirm a copied-board continuation, Flowgauge retains the owner-supplied original history on this device, even if you never press Save Snapshot.',
    'New Snapshots include the retained history and replacement Project evidence as frozen local records.',
    'Flowgauge does not upload the continuation file or its retained history record.',
    'Reopening a Snapshot makes no GitHub request. Use Load Project for a fresh read.',
    'Clearing site or app data can remove retained history. Keep the original continuation file or a saved Snapshot to recover it.',
  ];
  // Check rendered retention before checking the authoritative document.
  await expect(page.locator('#privacyIntro')).toContainText(promises[0]);
  for (const surface of [modal, page.locator('#privacyIntro'), page.locator('#privacyHostingNote')]) {
    for (const promise of promises) await expect(surface).toContainText(promise);
  }
  for (const surface of [page.locator('#privacyIntro'), page.locator('#privacyHostingNote')]) {
    await expect(surface).not.toContainText('Copied Project history');
  }
  // Exact privacy promises are the testing strategy's allowed document-wording guard.
  const privacy = fs.readFileSync(path.resolve(__dirname, '..', 'docs', 'PRIVACY.md'), 'utf8');
  expect(privacy).toMatch(/^## Copied Project history$/m);
  for (const promise of promises) expect(privacy.replace(/\s+/g, ' ')).toContain(promise);
});

// The desktop intro opens with a three-item summary and labelled sections so a reader can
// scan it, and the long repository and hosting detail sits behind two collapsed controls. Regrouping
// must not drop a disclosure: every sentence of the pre-change copy is still present, whitespace-folded.
test('desktop: the privacy intro opens with a practical summary and labelled sections that keep every native disclosure sentence', async ({ page }) => {
  await stubDesktopRuntime(page);
  await page.goto(INDEX_HTML, { waitUntil: 'load' });
  await page.locator('button#privacyLink').click();
  await expect(page.locator('#privacyModal')).toBeVisible();

  const items = page.locator('#privacySummary > li');
  await expect(page.locator('#privacySummary > li > strong')).toHaveText(['Stays on this machine:', 'Leaves this machine, and where to:', 'Removing a saved sign-in:']);
  await expect(items.nth(0)).toContainText('secure credential store');
  for (const text of ['Atlassian or GitHub', 'Flowgauge relay', 'AI provider you chose']) await expect(items.nth(1)).toContainText(text);
  for (const text of ['Disconnect removes a saved Jira or GitHub sign-in from this machine only', 'connected apps page', 'GitHub Settings → Applications → Authorized GitHub Apps']) await expect(items.nth(2)).toContainText(text);

  await expect(page.locator('#privacyIntro h3')).toHaveText(['Jira connection', 'GitHub sign-in', 'GitHub repositories', 'Coach and AI providers', 'Usage tab', 'Continuing a copied board']);
  await expect(page.locator('#privacyIntro details > summary')).toHaveText(['Request limits, review reads and deployment reads']);
  await expect(page.locator('#privacyHostingNote details > summary')).toHaveText(['Connections and saved data in full']);
  for (const details of await page.locator('#privacyIntro details, #privacyHostingNote details').all()) {
    expect(await details.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(false);
  }

  const fold = (text: string | null) => (text ?? '').replace(/\s+/g, ' ');
  const intro = fold(await page.locator('#privacyIntro').textContent());
  const hosting = fold(await page.locator('#privacyHostingNote').textContent());
  for (const sentence of NATIVE_INTRO_SENTENCES) expect(intro).toMatch(figure(sentence));
  for (const sentence of NATIVE_HOSTING_SENTENCES) expect(hosting).toMatch(figure(sentence));
  // Read on the summary item alone, so the longer Coach section cannot stand in for it.
  await expect(items.nth(1)).toContainText('to the AI provider you chose, under your own key. If you choose a Local server instead, it goes to that server on this computer, and leaves this machine only if that server passes it on.');
});
